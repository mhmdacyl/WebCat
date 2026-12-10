const htmlEscapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => htmlEscapes[character]);
}

export function appView(name: string, url: URL) {
  const title = escapeHtml(name);
  const address = escapeHtml(url.href);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="/launch.css">
</head>
<body>
  <header><a href="${address}" target="_blank" rel="noopener noreferrer">Open full app</a></header>
  <main>
    <iframe src="${address}" title="${title}" referrerpolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
      allow="fullscreen; geolocation; accelerometer; gyroscope; magnetometer"></iframe>
  </main>
</body>
</html>`;
}
