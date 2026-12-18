// Maps a catalog `deploy` block to the Hostinger Node.js build settings that
// override what the API detects from the archive.
const MAPPING = {
  appType: 'app_type',
  buildCommand: 'build_script',
  outputDirectory: 'output_directory',
  entryFile: 'entry_file',
  nodeVersion: 'node_version',
  packageManager: 'package_manager',
};

export function catalogBuildSettings(deploy = {}) {
  return Object.fromEntries(
    Object.entries(MAPPING)
      .filter(([key]) => deploy[key])
      .map(([key, field]) => [field, deploy[key]]),
  );
}
