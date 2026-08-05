// This is your single source of truth for frontend config.
// UPDATE THESE URLS TO MATCH YOUR DEPLOYMENT:

// When the page is opened from localhost, talk to a local backend instead of the
// deployed one. Without this, testing locally silently posts real submissions to
// the sandbox API — the page looks like it is working while the local server you
// are trying to test never sees a request.
const existingConfig = window.APP_CONFIG || {};
const IS_LOCAL = ['localhost', '127.0.0.1', '::1', ''].includes(window.location.hostname);

const APP_CONFIG = {
  // 1. The URL where your backend API is hosted.
  //    Local development uses the local backend on port 8000. Public deployments
  //    should use the current host so browser requests resolve to the deployed API.
  BACKEND_URL: existingConfig.BACKEND_URL || (IS_LOCAL ? 'http://localhost:8000' : window.location.origin),

  // 2. The URL where your frontend is hosted and running locally.
  //    Merchant UI may be on 4000, admin review on 5000.
  FRONTEND_URL: window.location.origin
};

window.APP_CONFIG = APP_CONFIG;
