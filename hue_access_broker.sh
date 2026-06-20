#!/bin/bash
# Description: Secure configuration broker
# This script is called via sudo -u to access restricted files.

ROLE=$1
CONFIG_DIR="/etc/hue/configs"

# 1. Validation: Check if the role argument is provided
if [ -z "$ROLE" ]; then
    echo '{"error": "Missing role argument"}'
    exit 1
fi

# 2. Logic: Map the role to a specific absolute file path
if [ "$ROLE" == "guest" ]; then
    CONFIG_FILE="${CONFIG_DIR}/guest_config.json"
elif [ "$ROLE" == "admin" ]; then
    CONFIG_FILE="${CONFIG_DIR}/admin_config.json"
else
    echo '{"error": "Access Denied: Unknown Role"}'
    exit 1
fi

# 3. Execution: Attempt to read the file if the CURRENT OS-User is existent
if [ -f "$CONFIG_FILE" ]; then
    cat "$CONFIG_FILE"
else
    # This error occurs if the file is missing OR if permission is denied
    echo '{"error": "Configuration inaccessible or missing"}'
    exit 1
fi

