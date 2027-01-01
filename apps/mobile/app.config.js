const fs = require('node:fs');
const path = require('node:path');

module.exports = ({ config }) => {
  const file = process.env.FIREBASE_ANDROID_GOOGLE_SERVICES_FILE ||
    (fs.existsSync(path.join(__dirname, 'google-services.json')) && './google-services.json');
  if (file) {
    const filename = path.resolve(__dirname, file);
    if (!fs.existsSync(filename)) throw new Error('Firebase Android configuration file not found.');
    const services = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const matches = services.client?.some(client =>
      client.client_info?.android_client_info?.package_name === config.android.package);
    if (!matches || !services.project_info?.project_id) {
      throw new Error('Download google-services.json for ' + config.android.package + ' from Firebase.');
    }
  }
  return {
    ...config,
    android: { ...config.android, ...(file && { googleServicesFile: file }) },
    extra: { ...config.extra, androidPush: Boolean(file) },
  };
};
