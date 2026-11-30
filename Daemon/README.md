# BDDevCrew daemon (Windows)

The same BDDevCrew executable launches either mode. The daemon code runs in Node mode; this does not require a second executable installation.

- Normal launch: if `--serv` is already running under the same Windows account, Electron connects on loopback without prompting for the pairing code. Closing this UI leaves the server running. If there is no server, it starts a child daemon over inherited private IPC and closes that child with the UI. An older server must be restarted with this version to advertise local discovery. Remote clients must provide the daemon pairing code.
- `--serv`: Windowless supervisor starts the daemon on `127.0.0.1:17263` and prints the address and a per-launch pairing code. The default advertised address is `wss://bddc.badung.net/bddevcrew`. Set `BDDEVCREW_PORT` to change the origin port.
- For use behind a configured Cloudflare Tunnel, set `BDDEVCREW_PUBLIC_URL=wss://<hostname>/bddevcrew`. Point the tunnel at `http://127.0.0.1:17263`. Do not expose the origin port. The Crew endpoint uses the daemon pairing code over WSS.
- On the client, set `BDDEVCREW_PAIRING_CODE` in its launch environment, then start `BDDevCrew.exe --connect wss://<hostname>/bddevcrew`. The code is a credential, not a PIN. Don't put it in arguments or shared logs. Restarting server mode invalidates it.
- The Crew client stores the daemon pairing code using Windows protected storage only after verifying the WSS handshake and daemon identity. Do not publish the pairing code or put it in a release asset.
- Start server mode under the Windows account provisioned for the three harnesses. Do not use LocalSystem to inherit a personal profile.
- App settings, browser data, and connection settings live at `%USERPROFILE%\.BDDevCrew`. UI and daemon errors are stored separately in its `logs` folder. The harnesses still use their own normal profile paths. The console displays method/traffic metadata, not message content.
- A live daemon keeps remote shells open during a client disconnect. It keeps a bounded output buffer, not a complete terminal recording. Restarting the daemon does not preserve the shell.
- This is a BDDevCrew protocol, not an Orca-client-compatible server; no Orca cloud, account, or BDGateway is involved.

### Switching computers

Save a named server in Settings → Local · Remote, then choose any saved server or this PC in the settings header. Crew keeps its main process and any local child alive; only the workspace view reloads. Server sessions and harness settings are read from the selected daemon. Remote switching requires an updated daemon. A failed switch keeps the current workspace and connection.

Appearance, editor behavior, input, sidebar preferences, registered project folders, alerts, sound, keyboard shortcuts, commands, and system/menu preferences remain on the UI computer. Tabs and layouts are stored locally under separate host IDs to prevent accidental cross-host execution. Existing jobs are not moved. A project path must exist on the computer executing the task.
