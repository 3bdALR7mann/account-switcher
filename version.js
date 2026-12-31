// The same as in manifest.json. Every change needs a new one, because that is how
// the popup notices that the browser still runs the worker of an older version.
// It even does so after a restart, when it already knows the new manifest.
export default "2.0.0";
