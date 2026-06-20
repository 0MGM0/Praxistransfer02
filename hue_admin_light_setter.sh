#!/bin/bash

# Configuration and Paths
ACTION=$1
GUEST_CONFIG="/etc/hue/configs/guest_config.json"
ADMIN_CONFIG="/etc/hue/configs/admin_config.json"

if [ "$ACTION" == "list" ]; then
    # Return both configs as a single JSON object for the Node.js frontend
    cat <<EOF
{
  "admin": $(cat "$ADMIN_CONFIG"),
  "guest": $(cat "$GUEST_CONFIG")
}
EOF

elif [ "$ACTION" == "update" ]; then
    # The second argument is the full JSON string from Node.js
    PAYLOAD=$2

    if [ -z "$PAYLOAD" ]; then
        echo '{"error": "No data received"}'
        exit 1
    fi

    # Validation: Use jq to ensure the payload is valid JSON before touching files
    if ! echo "$PAYLOAD" | jq empty 2>/dev/null; then
        echo '{"error": "Invalid JSON format"}'
        exit 1
    fi

    # Secure Write: Create the temp file in /tmp
    # This avoids "Permission Denied" errors in the restricted /etc folder
    TEMP_FILE="$(mktemp /tmp/guest_config.XXXX)"
    echo "$PAYLOAD" > "$TEMP_FILE"

    # Overwrite the guest config
    # This makes the file belong to 'hue-configs' automatically, mv would not work due to ownership issues
    cp "$TEMP_FILE" "$GUEST_CONFIG"

    # Check if the last copy command succeeded
    if [ $? -ne 0 ]; then
        echo '{"error": "Failed to move config. Check folder ownership of /etc/hue/configs"}'
        exit 1
    fi
    # Enforce Security: Reset ownership (by Setgid) and permissions
    chmod 640 "$GUEST_CONFIG"

    echo '{"success": true, "message": "Permissions and aliases updated"}'
else
    echo '{"error": "Invalid action specified"}'
    exit 1
fi


# Delete tmp files at the end of the script execution
trap 'rm -f "$TEMP_FILE"' EXIT
