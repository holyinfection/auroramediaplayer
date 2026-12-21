// Late-bound dispatchers shared by the feature views.
//
// List rows, screens and settings need to start playback, open an artist or a
// playlist, render the player or enter a route. Importing playback.js,
// transport.js or router.js from them would close a cycle (those modules
// already depend on the views they drive), so they call the handles below
// instead. app.js — the one place that knows every module — fills the hub
// once during boot. The keys match the functions of the same name in
// playback.js, transport.js, artist.js, playlists.js, router.js and now.js.
export const actions = {};

/** Register the shared dispatchers. Called once from app.js after imports. */
export function provideActions(handlers) {
  Object.assign(actions, handlers);
}
