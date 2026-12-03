// Menu clic droit sur une image -> panneau latéral « Analyse photo ».
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "osint-photo",
    title: "Analyser les métadonnées de cette image",
    contexts: ["image"],
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "osint-photo" || !tab) return;
  // à appeler tout de suite (geste de l'utilisateur), avant toute autre opération asynchrone
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  chrome.storage.session.set({
    pendingImage: { src: info.srcUrl, page: info.pageUrl || tab.url || "", tabId: tab.id, at: Date.now() },
  });
});
