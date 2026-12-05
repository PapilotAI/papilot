chrome.action.onClicked.addListener(tab => {
  if (tab.id !== undefined) {
    chrome.tabs.create({ url: chrome.runtime.getURL('project.html#' + tab.id) });
  }
});
