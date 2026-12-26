// The service worker of Web Push. It shows the notices that this browser selected, and it does nothing else.
// The server sends the facts and the language. This file writes the text.
const DOWNLOADED = { en: 'Downloaded', es: 'Descargado' };
const TEXTS = {
  stuck: { en: 'Stuck', es: 'Atascado' },
  upgraded: { en: 'Upgraded', es: 'Mejorado' },
  torrent_deleted: { en: 'Torrent deleted', es: 'Torrent borrado' },
};

const pad = (value) => String(value).padStart(2, '0');

self.addEventListener('push', (event) => {
  const { id, type, title, episode, language } = event.data.json();
  const texts = TEXTS[type] ?? DOWNLOADED;
  const text = texts[language] ?? texts.en;
  event.waitUntil(
    self.registration.showNotification(title.name ?? 'Ladarr', {
      // A movie has no episode.
      body: episode ? `S${pad(episode.season)}E${pad(episode.number)}: ${text}` : text,
      tag: id,
      // Relative to the scope, so it works under a URL base.
      data: { path: `catalog/${title.mediaType}/${title.ids.tmdb}` },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(new URL(event.notification.data.path, self.registration.scope).href));
});
