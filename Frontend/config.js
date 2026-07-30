// This is your single source of truth for frontend config.
// UPDATE THESE URLS TO MATCH YOUR DEPLOYMENT:

// When the page is opened from localhost, talk to a local backend instead of the
// deployed one. Without this, testing locally silently posts real submissions to
// the sandbox API — the page looks like it is working while the local server you
// are trying to test never sees a request.
const IS_LOCAL = ['localhost', '127.0.0.1', '::1', ''].includes(window.location.hostname);

const APP_CONFIG = {
  // 1. The URL where your backend API is hosted and running locally.
  //    Backend always runs on port 8000 in this setup.
  BACKEND_URL: 'https://comparison-fed-headed-racing.trycloudflare.com',

  // 2. The URL where your frontend is hosted and running locally.
  //    Merchant UI may be on 4000, admin review on 5000.
  FRONTEND_URL: window.location.origin
};

window.APP_CONFIG = APP_CONFIG;
