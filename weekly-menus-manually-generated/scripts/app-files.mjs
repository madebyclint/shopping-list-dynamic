// The browser app: everything the page loads from our own origin. The build
// copies these into dist/, and the server gives out nothing else from this
// folder. Data (menus, lists, data.json) comes from the database at runtime.
export const APP_FILES = ['index.html', 'styles.css', 'manifest.json', 'lib', 'icons'];
