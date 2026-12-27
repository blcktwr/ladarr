// The service worker of Web Push. It shows the notices that this browser selected, and it does nothing else.
// The server sends the facts and the language. This file writes the text.
const DOWNLOADED = { en: 'Downloaded', es: 'Descargado' };
const TEXTS = {
  stuck: { en: 'Stuck', es: 'Atascado' },
  upgraded: { en: 'Upgraded', es: 'Mejorado' },
  torrent_deleted: { en: 'Torrent deleted', es: 'Torrent borrado' },
  ratio_held: { en: 'Downloads held', es: 'Descargas retenidas' },
  ratio_released: { en: 'Downloads released', es: 'Descargas liberadas' },
  ratio_error: { en: 'Ratio error', es: 'Error de ratio' },
  freeleech_ending: { en: 'The freeleech ends in 1 hour', es: 'El freeleech termina en 1 hora' },
};

const pad = (value) => String(value).padStart(2, '0');

self.addEventListener('push', (event) => {
  const { id, type, title, episode, tracker, language } = event.data.json();
  const texts = TEXTS[type] ?? DOWNLOADED;
  const text = texts[language] ?? texts.en;
  event.waitUntil(
    // An event of the ratio has a tracker and no title.
    self.registration.showNotification(title?.name ?? tracker?.name ?? 'Ladarr', {
      // A movie has no episode.
      body: episode ? `S${pad(episode.season)}E${pad(episode.number)}: ${text}` : text,
      tag: id,
      // Relative to the scope, so it works under a URL base.
      data: { path: title ? `catalog/${title.mediaType}/${title.ids.tmdb}` : 'trackers' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(new URL(event.notification.data.path, self.registration.scope).href));
});
