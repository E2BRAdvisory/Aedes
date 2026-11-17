// Starts the self-hosted Redoc bundle (an ES module) on the spec of this server.
// External file on purpose: the CSP of Aedes allows no inline script (script-src 'self').
import { init } from "/api/v1/docs/redoc.standalone.js";

init(
  "/api/v1/openapi.yaml",
  { hideDownloadButton: false, disableSearch: false, expandResponses: "200" },
  document.getElementById("redoc"),
);
