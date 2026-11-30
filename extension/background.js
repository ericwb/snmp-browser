/* Background script (a service worker in Chrome, an event page in Firefox):
 * opens the SNMP Browser page.
 *
 * - Toolbar button: opens a new SNMP Browser tab (each tab is its own session).
 * - Address bar: type `snmp`, then Tab or Space, then an agent such as
 *   `switch1`, `10.0.0.1:1161` or `snmp://public@router/1.3.6.1.2.1.2.2`.
 * - Firefox also opens ext+snmp:// links (manifest protocol_handlers).
 * - First install: opens SNMP Browser, which guides the helper install.
 */

const api = globalThis.browser ?? globalThis.chrome;
const PAGE = api.runtime.getURL("browser.html");

async function openBrowser(target, disposition = "currentTab") {
  const url = target ? `${PAGE}#${encodeURIComponent(target)}` : PAGE;
  if (disposition === "currentTab") {
    await api.tabs.update({ url });
  } else {
    await api.tabs.create({ url, active: disposition === "newForegroundTab" });
  }
}

api.action.onClicked.addListener(() => openBrowser(null, "newForegroundTab"));

api.omnibox.setDefaultSuggestion({
  description: "Open SNMP Browser for an agent (e.g. switch1, 10.0.0.1:1161 or snmp://router/1.3.6.1.2.1.2.2)",
});

api.omnibox.onInputEntered.addListener((text, disposition) => {
  openBrowser(text.trim() || null, disposition);
});

// First install: open SNMP Browser, which walks the user through installing
// the helper if it isn't there yet.
api.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") openBrowser(null, "newForegroundTab");
});
