/* ============================================================================
 * Auto-NCD — Public update service configuration (v1.9.0)
 * ============================================================================ */
(function (root) {
  const API_BASE_URL =
    "https://script.google.com/macros/s/AKfycbzmPeFMTKNSHsx32pJoVLLNuFX0kpdnB8h_8VkmYylAt1CWnoXbfyTigjIkMe1jVX7P1Q/exec";

  const config = Object.freeze({
    EXTENSION_NAME: "Auto-NCD",
    VERSION: "1.9.0",
    API_BASE_URL,
    API_REQUEST_TIMEOUT_MS: 15000,
    UPDATE_CHECK_INTERVAL_MS: 6 * 60 * 60 * 1000,
    ZIP_FILENAME_PREFIX: "Auto-NCD v"
  });

  if (root && typeof root === "object") {
    root.NAND_API_CONFIG = config;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
