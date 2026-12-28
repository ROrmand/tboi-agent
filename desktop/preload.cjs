"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("workbenchApi", Object.freeze({
  editor: input => ipcRenderer.invoke("workbench:editor", input),
  onEditorProgress: callback => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("workbench:editor-progress", listener);
    return () => ipcRenderer.removeListener("workbench:editor-progress", listener);
  },
  listItems: () => ipcRenderer.invoke("workbench:list-items"),
  openItem: (itemId) => ipcRenderer.invoke("workbench:open-item", itemId),
  resumeConversation: (id) => ipcRenderer.invoke("workbench:resume-conversation", id),
  sendMessage: (input) => ipcRenderer.invoke("workbench:send-message", input),
  deleteItem: (itemId) => ipcRenderer.invoke("workbench:delete-item", itemId),
  syncItem: (itemId) => ipcRenderer.invoke("workbench:sync-item", itemId),
  onArtStatus: (callback) => {
    let pending = true;
    const listener = (_event, message) => {
      pending = false;
      callback(message);
    };
    ipcRenderer.on("workbench:art-status", listener);
    ipcRenderer.invoke("workbench:get-art-status").then(message => {
      if (pending) callback(message);
    });
    return () => {
      pending = false;
      ipcRenderer.removeListener("workbench:art-status", listener);
    };
  },
  onProgress: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on("workbench:progress", listener);
    return () => ipcRenderer.removeListener("workbench:progress", listener);
  },
  getStatus: (packageDir) => ipcRenderer.invoke("workbench:get-status", packageDir),
  listDrafts: () => ipcRenderer.invoke("workbench:list-drafts"),
  getDraft: (draftId) => ipcRenderer.invoke("workbench:get-draft", draftId),
  createDraft: (input) => ipcRenderer.invoke("workbench:create-draft", input),
  saveRevision: (draftId, input) => ipcRenderer.invoke("workbench:save-revision", draftId, input),
  validatePackage: (packageDir) => ipcRenderer.invoke("workbench:validate-package", packageDir),
  inspectPackage: (packageDir) => ipcRenderer.invoke("workbench:inspect-package", packageDir),
  syncPackage: (packageDirOrOptions) => ipcRenderer.invoke("workbench:sync-package", packageDirOrOptions),
  getReloadGuidance: (packageDir) => ipcRenderer.invoke("workbench:reload-guidance", packageDir),
  launchRepentogon: () => ipcRenderer.invoke("workbench:launch-repentogon"),
  openLog: () => ipcRenderer.invoke("workbench:open-log"),
  generateArt: (input) => ipcRenderer.invoke("workbench:generate-art", input),
  authorItem: (input) => ipcRenderer.invoke("workbench:author-item", input),
  saveAuthoredEdits: (input) => ipcRenderer.invoke("workbench:save-authored-edits", input),
  inspectLogScenario: (input) => ipcRenderer.invoke("workbench:inspect-log-scenario", input),
  recordScenarioResult: (input) => ipcRenderer.invoke("workbench:record-scenario-result", input),
}));
