// Runtime singletons shared by the feature modules.
//
// app.js creates them once and hands them over with setInstances(). Modules
// import `engine`, `visualizer`, `lyrics` and `eq` from here as live bindings,
// so they always see the same objects the orchestrator created. Nothing in the
// module graph calls these before app.js has assigned them: all users are
// inside functions that run after initApp() wired the UI.

export let engine = null;
export let visualizer = null;
export let lyrics = null;
export let eq = null;

export function setInstances(next) {
  engine = next.engine;
  visualizer = next.visualizer;
  lyrics = next.lyrics;
  eq = next.eq;
}
