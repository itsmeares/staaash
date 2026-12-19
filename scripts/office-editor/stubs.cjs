// ranuts's editor fixes import parts of its own app that the frame never
// runs. Each name here is one of those imports.
module.exports = {
  t: (key) => key,
  getDocumentMimeType: () => "",
  DOCUMENT_TYPE_MAP: {},
  X2TConverter: class {},
  saveFileToDisk: () => {},
  getDocmentObj: () => ({}),
};
