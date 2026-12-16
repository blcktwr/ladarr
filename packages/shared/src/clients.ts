// The settings that a new download client has. A saved client that lacks a setting gets its default.
export const CLIENT_DEFAULTS = {
  maxDownloads: 0,
  trackerSeconds: 2,
  pollSeconds: 10,
  timeoutSeconds: 15,
  rereadMinutes: 15,
  replaceDeleted: true,
  deleteFiles: true,
};
