const express = require('express');
const { exec } = require('child_process');
const path = require('path');
const axios = require('axios');
const app = express();
const brokerScript = '/usr/local/bin/hue_access_broker.sh';
const lightSetterScript = '/usr/local/bin/hue_admin_light_setter.sh';
const PORT = 8080;

// Axios instance with connection pooling and keep-alive
const axiosInstance = axios.create({
    timeout: 3000,
    httpAgent: new (require('http').Agent)({ keepAlive: true, maxSockets: 10 }),
    httpsAgent: new (require('https').Agent)({ keepAlive: true, maxSockets: 10 })
});

// Mapping of IP address prefixes to user roles and corresponding OS users
const IP_ROLE_MAP = {
    '10.0.10':  { role: 'admin', osUser: 'admin_user' },
    '10.100': { role: 'guest', osUser: 'guest_user' }
};

// Populated dynamically from the broker script
let BRIDGE_IP = null;
let USERNAME = null;

// Caching with TTL (Time To Live)
const configCache = {};
const bridgeCache = { data: null, timestamp: 0, ttl: 5000 }; // 5 second cache for bridge data
const adminCache = { data: null, timestamp: 0, ttl: 10000 }; // 10 second cache for admin data

function isCacheExpired(cache) {
    return Date.now() - cache.timestamp > cache.ttl;
}

app.use(express.json());
app.use(express.static('public'));

function getClientIp(req) {
    return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
        .split(',')[0].trim().replace('::ffff:', '');
}

function getRoleFromIp(clientIp) {
    try {
        for (const [ipPrefix, mapping] of Object.entries(IP_ROLE_MAP)) {
            if (clientIp.startsWith(ipPrefix)) {
                return mapping;
            }
        }
        throw new Error(`IP ${clientIp} does not match any known role prefixes`);
    } catch (err) {
        console.log(err);
        return { role: 'unknown', osUser: 'unknown' };
    }
}

//Calls the bash script as a specific user to retrieve the individual config
async function getClientConfig(clientIp) {
    if (configCache[clientIp]) {
        console.log(`[CONFIG] Cache HIT for IP ${clientIp} (role: ${getRoleFromIp(clientIp).role})`);
        return configCache[clientIp];
    }

    console.log(`[CONFIG] Cache MISS for IP ${clientIp} - fetching fresh config`);
    const mapping = getRoleFromIp(clientIp);

    return new Promise((resolve, reject) => {

        const command = `sudo -u ${mapping.osUser} /usr/bin/bash ${brokerScript} ${mapping.role}`;

        exec(command, (error, stdout, stderr) => {
            // Log EVERYTHING for debugging
            console.log(`[CONFIG] Command executed for ${clientIp}:`, command);
            console.log(`[CONFIG] STDOUT length: ${stdout.length} bytes`);
            if (stderr) console.log(`[CONFIG] STDERR:`, stderr);

            if (error) {
                // If the script returned the JSON error, stdout will contain it
                try {
                    const errJson = JSON.parse(stdout);
                    reject(new Error(`Broker Error: ${errJson.error}`));
                } catch (e) {
                    reject(new Error(`OS Error: ${stderr || error.message}`));
                }
            } else {
                try {
                    const config = JSON.parse(stdout);
                    console.log(`[CONFIG] Parsed config for ${clientIp}: role=${config.role}, allowedRooms=${config.allowedRooms.length}`);

                    if (!BRIDGE_IP || !USERNAME) {
                        BRIDGE_IP = config.bridgeIp;
                        USERNAME = config.username;
                    }

                    configCache[clientIp] = config;
                    resolve(config);
                } catch (parseError) {
                    reject(new Error('Invalid JSON from broker.'));
                }
            }
        });
    });
}

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/config', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const config = await getClientConfig(clientIp);
        res.json(config);
    } catch (err) {
        res.status(403).json({ error: err.message });
    }
});

app.get('/rooms', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        console.log(`[ROOMS] Request from IP: ${clientIp}`);
        const clientConfig = await getClientConfig(clientIp);
        console.log(`[ROOMS] Got config: role=${clientConfig.role}, allowedRooms=${clientConfig.allowedRooms.join(', ') || 'NONE'}`);

        // Ensure we have bridge credentials (loaded from admin first)
        if (!BRIDGE_IP || !USERNAME) {
            await getClientConfig('10.0.10.1');
        }

        // Check if bridge cache is still fresh
        if (bridgeCache.data && !isCacheExpired(bridgeCache)) {
            console.log(`[ROOMS] Using CACHED bridge data (${Math.round((Date.now() - bridgeCache.timestamp) / 1000)}s old)`);
            const { groups, allLights } = bridgeCache.data;
            const roomsWithLights = buildRoomsWithLights(groups, allLights, clientConfig);
            console.log(`[ROOMS] Returning ${roomsWithLights.length} allowed rooms`);
            return res.json(roomsWithLights);
        }

        // Fetch from bridge using optimized axios instance
        console.log(`[ROOMS] Bridge cache expired/empty - fetching fresh data`);
        const groupsRes = await axiosInstance.get(`http://${BRIDGE_IP}/api/${USERNAME}/groups`);
        const groups = groupsRes.data;
        const lightsRes = await axiosInstance.get(`http://${BRIDGE_IP}/api/${USERNAME}/lights`);
        const allLights = lightsRes.data;

        // Cache bridge data with TTL
        bridgeCache.data = { groups, allLights };
        bridgeCache.timestamp = Date.now();

        const roomsWithLights = buildRoomsWithLights(groups, allLights, clientConfig);
        console.log(`[ROOMS] Returning ${roomsWithLights.length} allowed rooms from fresh data`);
        res.json(roomsWithLights);
    } catch (err) {
        console.error(`[ROOMS] Error: ${err.message}`);
        res.status(500).json({ error: "Bridge Connection Error" });
    }
});

// Helper function to build rooms with lights (reduces code duplication)
function buildRoomsWithLights(groups, allLights, clientConfig) {
    return Object.keys(groups)
        .filter(id => groups[id].type === 'Room')
        .map(id => {
            const room = groups[id];
            const lights = room.lights.map(lId => ({
                id: lId,
                name: allLights[lId]?.name || 'Unknown',
                on: allLights[lId]?.state?.on || false,
                bri: allLights[lId]?.state?.bri || null,
                type: allLights[lId].type || null
            }));
            const displayName = clientConfig.roomAliases?.[room.name] || room.name;
            return { id, name: displayName, internalName: room.name, lights };
        })
        .filter(room => clientConfig.allowedRooms.includes(room.internalName));
}

app.get('/rooms/:roomId/lights', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const clientConfig = await getClientConfig(clientIp);
        const roomId = req.params.roomId;

        // Ensure we have bridge credentials
        if (!BRIDGE_IP || !USERNAME) {
            await getClientConfig('10.0.10.1');
        }

        // Fetch or use cached bridge data
        let groups, allLights;

        if (bridgeCache.data && !isCacheExpired(bridgeCache)) {
            // Reuse cached data
            ({ groups, allLights } = bridgeCache.data);
        } else {
            // Fetch fresh data
            const groupsRes = await axiosInstance.get(`http://${BRIDGE_IP}/api/${USERNAME}/groups`);
            groups = groupsRes.data;
            const lightsRes = await axiosInstance.get(`http://${BRIDGE_IP}/api/${USERNAME}/lights`);
            allLights = lightsRes.data;

            // Update cache
            bridgeCache.data = { groups, allLights };
            bridgeCache.timestamp = Date.now();
        }

        // Find the room
        const room = groups[roomId];
        if (!room) {
            return res.status(404).json({ error: 'Room not found' });
        }

        // Check if user has access to this room
        if (!clientConfig.allowedRooms.includes(room.name)) {
            return res.status(403).json({ error: 'Access denied to this room' });
        }

        // Get all lights in this room
        const lights = room.lights.map(lId => ({
            id: lId,
            name: allLights[lId]?.name || 'Unknown',
            on: allLights[lId]?.state?.on || false,
            bri: allLights[lId]?.state?.bri || 0
        }));

        res.json(lights);
    } catch (err) {
        console.error(`Error fetching room lights: ${err.message}`);
        res.status(500).json({ error: "Failed to fetch lights" });
    }
});

app.get('/api/admin/guest-permissions', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const adminConfig = await getClientConfig(clientIp);

        // Only admins
        if (adminConfig.role !== 'admin') {
            return res.status(403).json({ error: 'Access denied: admin rights are necessary' });
        }

        // Check if admin cache is fresh
        if (adminCache.data && !isCacheExpired(adminCache)) {
            return res.json(adminCache.data);
        }

        // Get data via hue_admin_light_setter --> allowed in sudoers
        const command = `/usr/bin/sudo -u admin_user /usr/bin/bash ${lightSetterScript} list`;

        exec(command, async (error, stdout, stderr) => {
            if (error) {
                console.error(`Error while loading permissions: ${stderr}`);
                return res.status(500).json({ error: 'Configuration could not be found.' });
            }

            try {
                const { admin, guest } = JSON.parse(stdout);

                // Fetch or use cached bridge data
                let groups;
                if (bridgeCache.data && !isCacheExpired(bridgeCache)) {
                    ({ groups } = bridgeCache.data);
                } else {
                    const groupsRes = await axiosInstance.get(`http://${BRIDGE_IP}/api/${USERNAME}/groups`);
                    groups = groupsRes.data;
                }



                // Mapping of data
                const roomManagementList = Object.keys(groups)
                    .filter(id => groups[id].type === 'Room')
                    .map(id => {
                        const internalName = groups[id].name;
                        return {
                            id: id,
                            internalName: internalName,
                            displayName: admin.roomAliases?.[internalName] || internalName,
                            isAllowedForGuest: guest.allowedRooms.includes(internalName),
                            guestAlias: guest.roomAliases?.[internalName] || internalName
                        };
                    });

                const responseData = {
                    rooms: roomManagementList,
                    bridgeIp: BRIDGE_IP
                };

                // Cache admin data with TTL
                adminCache.data = responseData;
                adminCache.timestamp = Date.now();

                res.json(responseData);

            } catch (parseError) {
                console.log(parseError);
                console.error("JSON Parse Error (admin data):", stdout);
                res.status(500).json({ error: 'Wrong format from admin data' });
            }
        });
    } catch (err) {
        console.error(`Overall error: ${err.message}`);
        res.status(500).json({ error: 'Error on server: Not having the right permissions' });
    }
});

app.post('/light/:id/on', async (req, res) => {
    const { on } = req.body;
    try {
        console.log(`Setting light ${req.params.id} to ${on}`);
        await axiosInstance.put(`http://${BRIDGE_IP}/api/${USERNAME}/lights/${req.params.id}/state`, { on });
        // Invalidate cache after state change
        bridgeCache.timestamp = 0;
        res.json({ success: true, message: 'Light updated' });
    } catch (err) {
        console.error(`Error controlling light: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.post('/light/:id/brightness', async (req, res) => {
    const { bri } = req.body;
    try {
        console.log(`Setting light ${req.params.id} brightness to ${bri}`);
        await axiosInstance.put(`http://${BRIDGE_IP}/api/${USERNAME}/lights/${req.params.id}/state`, { bri });
        // Invalidate cache after state change
        bridgeCache.timestamp = 0;
        res.json({ success: true, message: 'Brightness updated' });
    } catch (err) {
        console.error(`Error setting brightness: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.post('/room/:id/toggle', async (req, res) => {
    try {
        console.log(`Toggling room ${req.params.id}`);
        const groupRes = await axiosInstance.get(`http://${BRIDGE_IP}/api/${USERNAME}/groups/${req.params.id}`);
        const currentOn = groupRes.data.action.on;
        await axiosInstance.put(`http://${BRIDGE_IP}/api/${USERNAME}/groups/${req.params.id}/action`, { on: !currentOn });
        // Invalidate cache after state change
        bridgeCache.timestamp = 0;
        res.json({ success: true, message: 'Room toggled' });
    } catch (err) {
        console.error(`Error toggling room: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.post('/room/:id/brightness', async (req, res) => {
    const { bri } = req.body;
    try {
        console.log(`Setting room ${req.params.id} brightness to ${bri}`);
        await axiosInstance.put(`http://${BRIDGE_IP}/api/${USERNAME}/groups/${req.params.id}/action`, { bri });
        // Invalidate cache after state change
        bridgeCache.timestamp = 0;
        res.json({ success: true, message: 'Room brightness updated' });
    } catch (err) {
        console.error(`Error setting room brightness: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/guest-permissions', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const clientConfig = await getClientConfig(clientIp);

        console.log(`[ADMIN PERMS] Setting admin guest permissions for ${clientIp}`);

        // Only allow this action for admin
        if (clientConfig.role !== 'admin') {
            return res.status(403).json({ error: 'Access denied' });
        }

        const { allowedRooms } = req.body;

        if (!Array.isArray(allowedRooms)) {
            return res.status(400).json({ error: 'allowedRooms must be an array' });
        }

        console.log(`[ADMIN PERMS] Received allowedRooms: ${allowedRooms.join(', ')}`);

        // Fetch current guest config to preserve aliases and other settings as admin_user
        const guestConfigCommand = `sudo -u admin_user /usr/bin/bash ${brokerScript} guest`;

        exec(guestConfigCommand, async (error, stdout, stderr) => {
            if (error) {
                console.error(`[ADMIN PERMS] Error fetching guest config: ${stderr}`);
                return res.status(500).json({ error: 'Failed to fetch current guest config' });
            }

            try {
                const currentGuestConfig = JSON.parse(stdout);
                console.log(`[ADMIN PERMS] Current guest config loaded`);
                console.log(`[ADMIN PERMS] Current allowed rooms: ${currentGuestConfig.allowedRooms.join(', ')}`);

                // Update only the allowedRooms, preserve roomAliases and other settings
                const updatedGuestConfig = {
                    ...currentGuestConfig,
                    allowedRooms: allowedRooms
                };

                console.log(`[ADMIN PERMS] Updated allowed rooms: ${updatedGuestConfig.allowedRooms.join(', ')}`);
                console.log(`[ADMIN PERMS] Preserved aliases: ${Object.keys(updatedGuestConfig.roomAliases).join(', ')}`);

                const payload = JSON.stringify(updatedGuestConfig);
                console.log(`[ADMIN PERMS] Payload size: ${payload.length} bytes`);
                console.log(`[ADMIN PERMS] Payload: ${payload}`);
                console.log(`[ADMIN PERMS] Payload parsed check: ${JSON.stringify(JSON.parse(payload))}`);

                // Properly escape the payload for shell execution
                // Replace single quotes with '\'' to safely pass through bash
                const escapedPayload = payload.replace(/'/g, "'\\''");
                console.log(`[ADMIN PERMS] Escaped payload length: ${escapedPayload.length} bytes`);

                // Execute update via hue_admin_light_setter.sh
                const updateCommand = `/usr/bin/sudo -u admin_user /usr/bin/bash ${lightSetterScript} update '${escapedPayload}'`;
                console.log(`[ADMIN PERMS] Update command: ${updateCommand.substring(0, 100)}...`);

                exec(updateCommand, (updateError, updateStdout, updateStderr) => {
                    if (updateError) {
                        console.error(`[ADMIN PERMS] Sudo error during update: ${updateStderr}`);
                        return res.status(500).json({ error: "Update unsuccessful" });
                    }

                    if (updateStdout) {
                        console.log(`[ADMIN PERMS] Admin update successful`);
                        console.log(`[ADMIN PERMS] Update output: ${updateStdout}`);
                    }
                    if (updateStderr) {
                        console.log(`[ADMIN PERMS] Update stderr: ${updateStderr}`);
                    }

                    // Clear ALL config caches (both admin and guest)
                    let adminClearedCount = 0;
                    let guestClearedCount = 0;
                    Object.keys(configCache).forEach(ip => {
                        const role = getRoleFromIp(ip);
                        console.log(`[ADMIN PERMS] Checking cache for IP ${ip}: role = ${role.role}`);
                        if (role.role === 'admin') {
                            console.log(`[ADMIN PERMS] Clearing admin config cache for IP: ${ip}`);
                            delete configCache[ip];
                            adminClearedCount++;
                        }
                        if (role.role === 'guest') {
                            console.log(`[ADMIN PERMS] Clearing guest config cache for IP: ${ip}`);
                            delete configCache[ip];
                            guestClearedCount++;
                        }
                    });

                    console.log(`[ADMIN PERMS] Cleared ${adminClearedCount} admin and ${guestClearedCount} guest config cache entries`);
                    console.log(`[ADMIN PERMS] Total configCache size before: ${Object.keys(configCache).length}`);

                    // Force complete bridge and admin cache invalidation
                    bridgeCache.data = null;
                    bridgeCache.timestamp = 0;
                    adminCache.data = null;
                    adminCache.timestamp = 0;

                    console.log(`[ADMIN PERMS] Bridge cache and admin cache completely cleared`);
                    console.log(`[ADMIN PERMS] allowedRooms set to: ${JSON.stringify(allowedRooms)}`);
                    console.log(`[ADMIN PERMS] Next request from guest will fetch fresh config with rooms: ${allowedRooms.length > 0 ? allowedRooms.join(', ') : 'NONE (all access revoked)'}`);

                    res.json({ success: true, message: 'Guest permissions updated successfully' });
                });

            } catch (parseError) {
                console.error(`[ADMIN PERMS] Error parsing guest config: ${parseError.message}`);
                res.status(500).json({ error: 'Failed to parse guest configuration' });
            }
        });

    } catch (err) {
        console.error(`[ADMIN PERMS] Unexpected error: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});


app.listen(PORT, '0.0.0.0', () => {
    console.log(`Secure Hue Gateway running on port ${PORT}`);
});
