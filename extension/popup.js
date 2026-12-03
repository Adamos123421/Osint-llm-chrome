// Choix du mode. L'id de fenêtre est lu à l'avance : chrome.sidePanel.open doit être appelé
// directement dans le clic (geste de l'utilisateur), sans attendre autre chose avant.
let windowId = null;
chrome.windows.getCurrent().then((w) => { windowId = w.id; });

document.getElementById("osint").addEventListener("click", async () => {
  const url = chrome.runtime.getURL("app.html");
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
  window.close();
});

document.getElementById("photo").addEventListener("click", () => {
  chrome.sidePanel.open({ windowId }).then(() => window.close());
});
