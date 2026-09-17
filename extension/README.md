# netcapture extension

Records all network traffic from Chrome and uploads it to a netcapture server as
HAR captures.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Open the extension's **Settings** and enter the server's secret. If this
   folder was downloaded from a netcapture server, the server address is already
   set; otherwise enter it as well.

## Use

Click the toolbar button, choose a project, and click **Start recording**. Click
**Stop recording** when done. Captures are available on the server at
`/captures`.

Documentation: https://github.com/davidhill-hash/netcapture/blob/main/docs/extension.md
