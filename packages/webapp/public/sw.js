// The service worker of Web Push. It shows the notice of a download of a title with the bell, and it does nothing else.
// The server sends the facts and the language. This file writes the text.
const DOWNLOADED = { en: 'Downloaded', es: 'Descargado' };

const pad = (value) => String(value).padStart(2, '0');

self.addEventListener('push', (event) => {
  const { id, title, episode, language } = event.data.json();
  const text = DOWNLOADED[language] ?? DOWNLOADED.en;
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
