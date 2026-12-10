# WebCat

WebCat publishes static web apps and PWAs from a browser dashboard or an MCP client. Upload a standalone `.html` or `.htm` file, a ZIP, or a folder containing a built site. Each release gets a stable HTTPS link on its own hostname.

Already installed WebCat? Start with [first-time setup](#first-time-setup).

## Install

```sh
docker pull ghcr.io/mhmdacyl/webcat:latest
```

**Docker Compose** — Copy `.env.example` to `.env`. Generate a first-run setup key with `openssl rand -hex 32` and set `WEBCAT_SETUP_KEY`. To connect ChatGPT, generate a second secret and set `WEBCAT_OAUTH_CLIENT_SECRET`. Then run `docker compose up -d`. Compose keeps the three upstream ports on loopback by default. If the reverse proxy runs on a separate LAN host, set `WEBCAT_PUBLISH_ADDRESS` to the Docker host's private address and restrict incoming traffic to the proxy.

### Unraid

1. Open the **Terminal** (`>_`) in Unraid. On a new installation, create the appdata folder and generate a setup key file. If the key file already exists, keep it and continue to step 2.

   ```sh
   install -d -o 99 -g 100 -m 750 /mnt/user/appdata/webcat
   (umask 077 && set -C && openssl rand -hex 32 > /mnt/user/appdata/webcat/setup.key) &&
     chown 99:100 /mnt/user/appdata/webcat/setup.key
   ```

2. Save the [WebCat Unraid template](templates/webcat.xml) as `/boot/config/plugins/dockerMan/templates-user/my-webcat.xml`. In Unraid, go to **Docker → Add Container** and select **webcat** from the template list.
3. Keep **Appdata** set to `/mnt/user/appdata/webcat`. In **Advanced View**, set **Setup key file** to `/data/setup.key`. Leave **First-run setup key** blank when using the file.
4. Configure either [direct LAN access](#direct-dashboard-access-on-a-trusted-lan) or your [HTTPS proxy](#dns-and-https-proxy). Select **Apply** and wait for WebCat to start. Continue with [first-time setup](#first-time-setup). [Unraid container configuration](https://docs.unraid.net/unraid-os/using-unraid-to/run-docker-containers/managing-and-customizing-containers/)

### Direct dashboard access on a trusted LAN

Set `WEBCAT_ADMIN_LAN_URL` to your Docker host's private IPv4 URL, for example `http://192.168.1.7:8787`. HTTP carries dashboard logins and session cookies without encryption. Keep this port private and use HTTPS for access outside your trusted LAN.

- **Docker Compose** — Set `WEBCAT_ADMIN_PUBLISH_ADDRESS=192.168.1.7` in `.env` to bind the dashboard port to that LAN interface.
- **Unraid** — Set **LAN dashboard URL** and add `-p 192.168.1.7:8787:8787/tcp` to **Extra Parameters** in Advanced View. Replace any dashboard port mapping that publishes port `8787` on every interface. Keep the loopback binding if a local proxy uses it.

Apply the configuration and open the LAN URL from your browser.

### DNS and HTTPS proxy

| Hostname | Container port | Access |
| --- | --- | --- |
| `pwa.seal-net.com` | `8787` | Private dashboard over LAN or VPN |
| `*.pwa-apps.seal-net.com` | `8788` | Public app links |
| `pwa-mcp.seal-net.com` | `8789` | Public MCP, OAuth, and temporary upload links |

Point the two public DNS routes at your existing HTTPS reverse proxy. Use a browser-trusted certificate for `pwa-mcp.seal-net.com` and a wildcard certificate for `*.pwa-apps.seal-net.com`. Configure private DNS and a trusted certificate for the dashboard. Limit the dashboard route to LAN or VPN users at the proxy and keep the upstream ports off the internet. Preserve the incoming `Host` header, forward the `Authorization` header, and allow request bodies of at least `110m` on the dashboard and MCP routes. For NGINX, set `proxy_set_header Host $host;` and `client_max_body_size 110m;` on those routes. Route the entire MCP hostname so OAuth discovery and temporary uploads work. For another domain, change `WEBCAT_ADMIN_URL`, `WEBCAT_APPS_DOMAIN`, and `WEBCAT_MCP_URL` together with the DNS, certs, and proxy routes.

#### Optional short app links

Set `WEBCAT_SHARE_URL=https://pwa.seal-net.com`, or **App share URL** in Unraid Advanced View. Use the exact HTTPS origin from `WEBCAT_ADMIN_URL` with no path. Select **Copy link** next to a published app to share its address, such as `https://pwa.seal-net.com/male-prayer-times`. The short link stays in the address bar while the app runs in a frame on its own HTTPS origin. Select **Open full app** to install the PWA or use features that require a top-level window. If `WEBCAT_SHARE_URL` is unset, app links open the isolated HTTPS hostname directly.

Dashboard sign-in still uses the dashboard URL or the configured LAN dashboard URL. If your proxy restricts the entire HTTPS dashboard hostname to the LAN or VPN, the short links share that restriction. For public short links, allow only the published app paths through the proxy and keep the dashboard and its API restricted. Public app hostnames continue to serve apps directly.

#### Optional first-level hosts on Cloudflare

To use Cloudflare Universal SSL for app hostnames, set `WEBCAT_APPS_DOMAIN=seal-net.com` and `WEBCAT_APP_HOST_PREFIX=webcat-`. In Unraid, set **Hosted apps domain** and **App hostname prefix**. This gives each app a first-level hostname such as `webcat-male-prayer-times.seal-net.com`. Short app links work with either hostname layout. [Cloudflare Universal SSL coverage](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)

Route the proxied `*.seal-net.com` DNS wildcard to your ingress and send app hosts to port `8788` with their original `Host` header. An apex wildcard also matches otherwise undefined subdomains. Exact DNS records take precedence. In Cloudflare Tunnel, put the app wildcard after existing exact-host routes and before the final catch-all. Leave the dashboard and MCP routes on their own ports. [Cloudflare wildcard DNS](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/) · [Tunnel ingress ordering](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/)

Changing the app domain or prefix changes the browser origin for existing apps. Browser data and installed PWAs stay associated with their original host.

### First-time setup

The setup key unlocks first-time setup. Keep it private. Once the Owner account exists, you sign in with the username and password for that account.

1. Open the WebCat dashboard. Use **WebUI** from WebCat's Unraid Docker menu if that shortcut points to your configured address. For direct LAN access, open your **LAN dashboard URL**, such as `http://192.168.1.7:8787`. With an HTTPS proxy, open your **Dashboard URL**.
2. Retrieve your setup key. On Unraid, if you followed the file setup above, open **Terminal** (`>_`) and run this command. Copy the printed key privately.

   ```sh
   cat /mnt/user/appdata/webcat/setup.key
   ```

   If you entered the key directly in the Unraid template, use the value you chose for **First-run setup key**. With Docker Compose, use `WEBCAT_SETUP_KEY` from `.env` or the contents of the file configured in `WEBCAT_SETUP_KEY_FILE`.
3. On the welcome screen, choose one of these paths:
   - **Set up new WebCat.** Enter a username, a password of at least 12 characters, and the **Setup key**. Select **Create Owner account** to open the dashboard. To add other people, open **Users**.
   - **Restore from Backup.** Enter the setup key for this installation, select your exported WebCat backup ZIP, and click **Restore backup**. Wait for WebCat to restart, then sign in with an account from the backup.

### Add WebCat to the iPhone Home Screen

Open your HTTPS dashboard in Safari, then choose **Share → Add to Home Screen**. Turn on **Open as Web App** when offered and tap **Add**. The gold WebCat icon opens the dashboard in a standalone window. If you already added the dashboard, remove the old Home Screen icon and add it again to see the new artwork. [Apple’s iPhone guide](https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26)

### User access

The Owner adds and removes members under **Users**. Members sign in with the password assigned to them and can change it under **Account**. Removing a user revokes their sessions and connections. Their apps stay live until the Owner removes them.

All accounts can browse the catalog and open published apps. Publishers can update files, roll back, or take their own apps offline. The Owner can also remove any app. Public links work in a browser without a WebCat account. A used app hostname stays reserved after removal to protect future deployments from cached content and service workers left in visitors' browsers.

### Backup and restore

The Owner can export a WebCat backup ZIP from **Backups**. It contains user accounts and password hashes, apps and their publication settings, and the files for current and previous revisions. Store the ZIP securely. Keep the deployment environment and reverse-proxy configuration separately.

For a fresh installation, follow [first-time setup](#first-time-setup) and choose **Restore from Backup**. On an existing installation, the Owner can restore from **Backups**. Restoring an existing instance replaces its active WebCat data with the backup. Review the confirmation, then sign in with an account from the backup after WebCat reloads. Existing sessions and MCP connections are revoked, so reconnect clients from **Connections**. The previous data directory remains available on the server for recovery. Allow enough disk space for the upload, extracted files, and existing data.

For backup files larger than the proxy's normal upload limit, raise the request-body limit and upload timeouts on the private dashboard's backup restore route. The MCP and PWA routes can keep their existing limits.

## Deploy an app

1. Open **Deploy app** and choose a standalone HTML page, a ZIP, or a built folder. Include the HTML launch page and the assets it references.
2. Select a launch page if WebCat finds several, choose the app name and URL slug, and publish. Turn on SPA routing for client-side routes that need the HTML page as a fallback.
3. Use **Update** to replace the files at the same URL. WebCat keeps the previous revision available for rollback. The app's own service worker controls how existing browser installations receive offline updates.

For React, Vue, Svelte, and other frameworks, upload the static output from your build. WebCat recognizes common output folders such as `dist`, `build`, and `out`. For source projects, build or export them first. Upload limits are 100 MiB per package, 500 MiB after ZIP extraction, and 10,000 ZIP entries. Browser install and offline features depend on the app's manifest, service worker, and browser support. [PWA installation requirements](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)

The dashboard uses each app's bundled manifest icon or favicon in its original colors. If a package has no supported local icon, WebCat shows the app's initials.

## Connect Codex, Claude, or ChatGPT

Use `https://pwa-mcp.seal-net.com/mcp` for your HTTPS deployment. Codex running on your computer can also use [direct LAN MCP access](#direct-mcp-access-on-a-trusted-lan). All connections inherit the permissions of the WebCat account that created them.

**Codex**

1. Sign in to WebCat and open **Connections**. Create and copy a connection token. WebCat displays it once. The first-run setup key is used only to create or restore an instance.
2. Set `WEBCAT_MCP_TOKEN` to the connection token in the shell or desktop session that starts Codex. Keep the token private.
3. Add the server with the address for your installation. For direct LAN access, substitute your configured LAN MCP URL.

   ```sh
   codex mcp add webcat --url https://pwa-mcp.seal-net.com/mcp --bearer-token-env-var WEBCAT_MCP_TOKEN
   ```

4. Start a new Codex session and ask it to list your WebCat apps. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

To deploy a built folder, Codex can package the folder as a ZIP, call `prepare_upload`, POST the file, and call `deploy_app` with the upload ID. The tool returns the live URL. `update_app` replaces files for an app you own.

```sh
curl --fail-with-body -F 'file=@webcat-build.zip' "$WEBCAT_UPLOAD_URL"
```

**Claude** — Add a custom connector using the MCP URL. Choose **API key** with **Authorization: Bearer** and paste a separate token created in WebCat. You can revoke that token from **Connections**. [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

**ChatGPT** — Add a custom MCP server using the MCP URL and OAuth. Use `webcat-chatgpt` as the client ID unless you configured another ID. Enter the client secret from your WebCat configuration. If ChatGPT displays a different redirect URI, copy it exactly into `WEBCAT_OAUTH_REDIRECT_URI` and restart WebCat. When the OAuth page asks for a pairing code, generate a one-time code in WebCat **Connections** and enter it. Your ChatGPT workspace must allow custom MCP servers and write tools. [ChatGPT custom MCP](https://developers.openai.com/api/docs/guides/custom-mcp-server)

Both Claude and ChatGPT can publish small HTML documents inline. For a ZIP, open the temporary upload page from `prepare_upload`, send the bundle, then ask the client to publish it. All published bundles use the same validation and ownership checks as the dashboard.

### Direct MCP access on a trusted LAN

Local Codex can reach WebCat over the LAN when both devices are on the same trusted network. Set `WEBCAT_MCP_LAN_URL` to the Docker host's private IPv4 address with the `/mcp` path, for example `http://192.168.1.7:8789/mcp`. WebCat uses this address for temporary upload links when Codex connects to it. HTTP carries the connection token and upload links without encryption. Keep this port private and use your HTTPS endpoint for remote clients and OAuth.

- **Docker Compose** — Set `WEBCAT_MCP_LAN_URL=http://192.168.1.7:8789/mcp` and `WEBCAT_MCP_PUBLISH_ADDRESS=192.168.1.7` in `.env`. Then run `docker compose up -d`. If you also run a local HTTPS proxy, configure its MCP upstream to use the address you bind here.
- **Unraid** — Edit the WebCat container and switch to **Advanced View**. Set **LAN MCP URL**. On a container created from an older template, add the variable `WEBCAT_MCP_LAN_URL` manually. Add `-p 192.168.1.7:8789:8789/tcp` to **Extra Parameters**. Replace any MCP port mapping that publishes port `8789` on every interface. Keep the loopback binding if a local proxy uses it. Select **Apply**.

## Develop and update

Use Node.js 24 and run `npm ci` and `npm test`. For a local server, set a random `WEBCAT_SETUP_KEY`, run `npm run build` followed by `npm start`, and open `http://localhost:8787`. Local apps use `*.apps.localhost:8788`, and the local MCP endpoint is `http://localhost:8789/mcp`.

GitHub Actions tests every change. Release tags such as `v0.1.0` publish `linux/amd64` and `linux/arm64` images as `:0.1.0` and `:latest`. To update an installation, pull the image and recreate the container with its existing `/data` volume or Unraid appdata mapping. Back up `/data` with the container stopped to capture both the database and app files together.
