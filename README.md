# WebCat

WebCat is a self-hosted dashboard for publishing static websites and progressive web apps (PWAs). Upload an HTML file, a ZIP, or a built folder from the dashboard, or publish from an MCP client. Each app has its own hostname and can be updated or rolled back without changing its address.

## Quick start with Docker Compose

Run these steps on the computer where you want to open WebCat. All three ports bind to loopback by default.

1. Install Docker with the Compose plugin. Clone the repository, or download its source ZIP and open a terminal in the extracted directory.

   ```sh
   git clone https://github.com/mhmdacyl/WebCat.git
   cd WebCat
   ```

2. Copy `.env.example` to `.env` using `cp .env.example .env` on Linux or macOS, or `Copy-Item .env.example .env` in PowerShell.
3. Generate a random setup key. Paste the output after `WEBCAT_SETUP_KEY=` in `.env` and keep it private.

   ```sh
   docker run --rm --entrypoint node ghcr.io/mhmdacyl/webcat:latest -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

4. Start WebCat, then open [http://localhost:8787](http://localhost:8787) and follow [first-time setup](#first-time-setup).

   ```sh
   docker compose up -d
   ```

The image comes from the [GitHub Container Registry](https://github.com/mhmdacyl/WebCat/pkgs/container/webcat) and supports Linux on amd64 and arm64. Compose stores accounts and app files in a named volume at `/data` inside the container.

| Local address | Purpose |
| --- | --- |
| `http://localhost:8787` | WebCat dashboard |
| `http://<slug>.apps.localhost:8788/` | Hosted app on the same computer |
| `http://localhost:8789/mcp` | MCP endpoint on the same computer |

## Install on Unraid

Replace `<SERVER_LAN_IP>` with the private IPv4 address of your own Unraid server.

1. On a new installation, open Unraid’s **Terminal** and create the appdata directory and setup key. Keep an existing setup key file.

   ```sh
   install -d -o 99 -g 100 -m 750 /mnt/user/appdata/webcat
   (umask 077 && set -C && openssl rand -hex 32 > /mnt/user/appdata/webcat/setup.key) &&
     chown 99:100 /mnt/user/appdata/webcat/setup.key
   ```

2. Download the [Unraid template](templates/webcat.xml) to the user templates directory.

   ```sh
   mkdir -p /boot/config/plugins/dockerMan/templates-user
   curl -fL https://raw.githubusercontent.com/mhmdacyl/WebCat/main/templates/webcat.xml \
     -o /boot/config/plugins/dockerMan/templates-user/my-webcat.xml
   ```

3. In Unraid, go to **Docker → Add Container** and select **WebCat** from the template list. Keep **Appdata** set to `/mnt/user/appdata/webcat`. In **Advanced View**, set **Setup key file** to `/data/setup.key` and leave **First-run setup key** blank when using the file.
4. Set **LAN dashboard URL** to `http://<SERVER_LAN_IP>:8787`. Append `-p <SERVER_LAN_IP>:8787:8787/tcp` to the existing **Extra Parameters**. The template’s existing loopback mappings can stay in place. Apply the configuration.
5. From a browser on the trusted LAN, open the **LAN dashboard URL** you set and follow [first-time setup](#first-time-setup). [Unraid container configuration](https://docs.unraid.net/unraid-os/using-unraid-to/run-docker-containers/managing-and-customizing-containers/)

The LAN dashboard lets you configure and manage apps. The default `*.apps.localhost` addresses are previews for a browser on the Docker host. To open hosted apps from another device, set up [HTTPS and DNS](#https-and-dns).

If you run Compose on a separate Linux server, set `WEBCAT_ADMIN_LAN_URL=http://<SERVER_LAN_IP>:8787` and `WEBCAT_ADMIN_PUBLISH_ADDRESS=<SERVER_LAN_IP>`, using that server’s private address. HTTP carries logins and session cookies without encryption. Use the LAN URL only on a trusted network.

## First-time setup

1. Open your dashboard. On Unraid, read the local key with `cat /mnt/user/appdata/webcat/setup.key` in the Unraid terminal. With Compose, use the key you saved in `.env`.
2. Choose **Set up new WebCat** to create the Owner account. Enter a username, a password of at least 12 characters, and the setup key. Choose **Restore from Backup** to bring back an existing installation instead. Enter this installation’s setup key, select your exported ZIP, and sign in with an account from the backup after WebCat restarts.
3. For regular dashboard access, sign in with your username and password. The setup key is for first-run creation or restore. Generate separate MCP connection tokens or pairing codes under **Connections**.

On iPhone, open your HTTPS dashboard in Safari and choose **Share → Add to Home Screen**. Turn on **Open as Web App** when offered. [Apple’s iPhone guide](https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26)

## Publish and manage apps

1. Select **Deploy app** and choose an HTML file, ZIP, or built folder containing the HTML entry point and its assets. To try a first local deployment, save `<!doctype html><title>Hello WebCat</title><h1>Hello WebCat</h1>` as `index.html` and upload it.
2. Choose a launch page if WebCat finds several. Name the app and choose its URL slug, such as `hello-web`. Turn on SPA routing for client-side routes that should fall back to the HTML page.
3. Select **Open** to launch the app or **Copy link** to share its address. Use **Update** to replace the files at the same URL. WebCat keeps the previous revision available for rollback.

Upload the static output from your framework. WebCat recognizes common output directories such as `dist`, `build`, and `out`. The upload limit is 100 MiB per package, 500 MiB after ZIP extraction, and 10,000 ZIP entries. Dashboard rows use a supported bundled manifest icon or favicon, with initials as a fallback. PWA installation and offline updates depend on the app’s manifest, service worker, and browser support. [PWA installation requirements](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)

The Owner manages accounts under **Users**. Members can change their password under **Account**. All accounts can see the app catalog. Publishers can update, roll back, disable, or remove their own apps. The Owner can remove any app. If the Owner removes a user, their sessions and connections are revoked and their apps stay published until removed.

Anyone who can reach a published app’s hostname can open it without a WebCat account. The hostname stays reserved after removal to protect future deployments from cached pages and service workers tied to that origin.

## HTTPS and DNS

Use this setup to run hosted apps on other devices or connect remote MCP clients. Replace the angle-bracket placeholders with hostnames under your control. Use separate hostnames for the dashboard and MCP and a separate hostname for each hosted app.

```dotenv
WEBCAT_ADMIN_URL=https://<DASHBOARD_HOST>
WEBCAT_APPS_DOMAIN=<APPS_DOMAIN>
WEBCAT_MCP_URL=https://<MCP_HOST>/mcp
```

In Unraid, set the corresponding **Dashboard URL**, **Hosted apps domain**, and **MCP URL** fields.

| Proxy hostname | WebCat upstream port | Access |
| --- | --- | --- |
| `<DASHBOARD_HOST>` | `8787` | Dashboard, typically on your LAN or VPN |
| `*.<APPS_DOMAIN>` | `8788` | A separate hostname for each app |
| `<MCP_HOST>` | `8789` | MCP tools, OAuth, and temporary upload links |

1. Point the relevant DNS names at your HTTPS ingress. Configure a browser-trusted certificate for each hostname and a wildcard certificate for `*.<APPS_DOMAIN>`. To issue a wildcard certificate with Let’s Encrypt, use its DNS-01 challenge. [Let’s Encrypt challenge types](https://letsencrypt.org/docs/challenge-types/)
2. Route the HTTPS hostnames to the ports above. Preserve the original `Host` header, including any port, on all three routes. Use `proxy_set_header Host $http_host;` with NGINX. Forward `Authorization` on the MCP route and route that hostname in full so discovery, OAuth, and upload links reach WebCat.
3. Keep the three upstream ports private. With a same-host proxy, use loopback. If the proxy runs elsewhere on the LAN, bind only the required ports to the server’s private interface and restrict access to the proxy. With Compose, `WEBCAT_PUBLISH_ADDRESS` changes the default bind address and the dashboard and MCP each have their own publish-address override. In Unraid, add the needed private bindings to **Extra Parameters** as in the LAN install.
4. Set the proxy’s request-body limit above the 100 MiB upload limit to allow multipart overhead. For example, NGINX can use `client_max_body_size 110m;` on dashboard and MCP routes. If you restore larger backups through the dashboard, raise the limit and timeout for `/api/backup/restore`.

### Optional short links

Set `WEBCAT_SHARE_URL=https://<DASHBOARD_HOST>` (Unraid **App share URL**) to the exact HTTPS dashboard origin. A link in the form `https://<DASHBOARD_HOST>/<APP_SLUG>` stays in the address bar while the app runs in a frame on its own origin. Choose **Open full app** to install the PWA or use features that require a top-level window.

Short links inherit the dashboard hostname’s network restrictions. If you want public short links with a private dashboard, expose only the intended app paths and keep dashboard access and API routes restricted. Without the optional setting, share links point directly to each app’s hostname.

### Optional first-level app hostnames

For first-level hosts in the form `webcat-<APP_SLUG>.<BASE_DOMAIN>`, set `WEBCAT_APPS_DOMAIN=<BASE_DOMAIN>` and `WEBCAT_APP_HOST_PREFIX=webcat-`. Configure HTTPS and routing for those app hosts. An apex wildcard matches otherwise undefined subdomains. Exact DNS records take precedence. If you use Cloudflare Tunnel, order exact hosts before any wildcard and put the final catch-all last. On a Cloudflare full setup zone, Universal SSL covers first-level subdomains. [Cloudflare certificate coverage](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/) · [Tunnel routing](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/)

Changing the app domain or prefix changes the browser origin for existing apps. Browsers keep existing installations and browser storage associated with the old origin.

## Connect MCP clients

Clients act with the permissions of the connected WebCat account. The **Connections** page shows the MCP URL for your setup.

### Codex on your computer

1. In **Connections**, create a bearer token and copy it. WebCat displays it once. Set `WEBCAT_MCP_TOKEN` in the environment that starts Codex.
2. Register the server using the URL displayed in WebCat.

   ```sh
   codex mcp add webcat --url http://localhost:8789/mcp --bearer-token-env-var WEBCAT_MCP_TOKEN
   ```

3. Start a new Codex session and ask it to list your WebCat apps. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

Use `http://localhost:8789/mcp` when Codex and WebCat run on the same computer. Use `https://<MCP_HOST>/mcp` for an HTTPS deployment. For a trusted LAN with two devices, set `WEBCAT_MCP_LAN_URL=http://<SERVER_LAN_IP>:8789/mcp`. With Compose, also set `WEBCAT_MCP_PUBLISH_ADDRESS=<SERVER_LAN_IP>` and recreate the container. In Unraid, set **LAN MCP URL** and append `-p <SERVER_LAN_IP>:8789:8789/tcp` to **Extra Parameters**. LAN HTTP carries tokens and temporary upload links without encryption.

### Claude and ChatGPT

Use your publicly reachable HTTPS MCP URL in the form `https://<MCP_HOST>/mcp`.

- **Claude** — Add a custom connector. Choose **API key** with **Authorization: Bearer**, and paste a bearer token created in WebCat just for Claude. [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- **ChatGPT** — Set a separate random `WEBCAT_OAUTH_CLIENT_SECRET` in the container, then restart WebCat. Add a custom MCP server with OAuth. Use `webcat-chatgpt` as the client ID unless you configured a different one, along with your configured client secret. If ChatGPT displays a different callback, copy it exactly into `WEBCAT_OAUTH_REDIRECT_URI` and restart WebCat. Generate a one-time code in **Connections** and enter it on the OAuth page. Your ChatGPT workspace must allow custom MCP servers and write tools. [ChatGPT custom MCP](https://developers.openai.com/api/docs/guides/custom-mcp-server)

Clients can publish small HTML files inline. For ZIPs, call `prepare_upload`, send the file to its temporary URL, and call `deploy_app` with the upload ID. Open the temporary URL in a browser to upload, or send the file from a local terminal. Use `update_app` to replace a deployment you own.

```sh
curl --fail-with-body -F 'file=@webcat-build.zip' "$WEBCAT_UPLOAD_URL"
```

## Activity

In WebCat 0.1.8 and later, the Owner can open **Activity** to inspect sign-ins, deployment changes, MCP operations, server events, and hosted app opens or failures. Filter by level or source, search by event, app, username, or IP, and request up to 500 results. Public visitors appear as anonymous. Logs include operation names and available request metadata. Passwords, connection tokens, request bodies, and URL query values are excluded.

WebCat keeps events for up to 30 days, with separate limits of 8,000 operational events and 2,000 hosted-app events. The activity database stays in the server data directory through a WebCat backup restore.

The request IP is the immediate network peer by default. If you use Cloudflare Tunnel, set `WEBCAT_TRUSTED_PROXY_IPS` to a comma-separated list of exact connector IPs that directly contact WebCat. WebCat accepts `CF-Connecting-IP` only from those peers.

## Back up, restore, and update

- **Export a backup** — As the Owner, open **Backup** and select **Download backup ZIP**. The archive contains accounts and password hashes, app settings, and the current and previous revision files. Store it privately. Save your environment settings and proxy configuration separately.
- **Restore a backup** — On a fresh server, choose **Restore from Backup** during setup. On an existing server, open **Backup** and select **Choose backup ZIP**. Confirm replacement of the active data. After WebCat restarts, sign in with an account from the backup and reconnect MCP clients. Allow disk space for the uploaded ZIP, the extracted files, and the existing data. The former data directory remains available on the server for recovery.
- **Update the container** — With Compose, run `docker compose pull` and `docker compose up -d`. In Unraid, update WebCat from the Docker tab. Keep the same `/data` volume or appdata mapping. If you need a filesystem-level backup that includes activity history, stop the container before copying all of `/data`.

## Develop locally

Use Node.js 24. Run `npm ci` and `npm test`. Set a random `WEBCAT_SETUP_KEY`, then run `npm run build` and `npm start` to start the local server. The same local addresses from the Compose quick start apply.

GitHub Actions tests changes and publishes versioned multi-architecture images and `:latest` to GitHub Container Registry.
