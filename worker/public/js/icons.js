// Icon glyphs: inner markup for a 24×24 viewBox, stroked with currentColor (see .icon in app.css).

export const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  newChat:
    '<path d="M11 4.5H7A2.5 2.5 0 0 0 4.5 7v10A2.5 2.5 0 0 0 7 19.5h10a2.5 2.5 0 0 0 2.5-2.5v-4"/>' +
    '<path d="M17.6 3.9a1.9 1.9 0 0 1 2.7 2.7L13 13.9l-3.4.7.7-3.4z"/>',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/>',
  more: '<path d="M5.5 12h.01M12 12h.01M18.5 12h.01" stroke-width="3"/>',
  copy:
    '<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/>' +
    '<path d="M15.5 8.5V6.2a1.7 1.7 0 0 0-1.7-1.7H6.2a1.7 1.7 0 0 0-1.7 1.7v7.6a1.7 1.7 0 0 0 1.7 1.7h2.3"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14"/>',
  regenerate: '<path d="M19 12a7 7 0 1 1-2.05-4.95"/><path d="M19 4.5V9h-4.5"/>',
  edit: '<path d="M14.5 5.5l4 4L9 19H5v-4z"/><path d="m12.5 7.5 4 4"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>',
  send: '<path d="M12 19V5m0 0-6 6m6-6 6 6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  external:
    '<path d="M14 5h5v5M19 5l-8 8"/>' +
    '<path d="M18 14v4a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 18V7.5A1.5 1.5 0 0 1 6.5 6H10"/>',
  sun:
    '<circle cx="12" cy="12" r="4"/>' +
    '<path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  moon: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>',
  monitor: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>',
  trash:
    '<path d="M4.5 7h15M10 11v6M14 11v6"/>' +
    '<path d="m6.5 7 .8 11.2a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8L17.5 7M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7"/>',
  think:
    '<path d="M9.5 18h5M10.5 21h3"/>' +
    '<path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1.1 1.3 1.1 2.2h5c0-.9.5-1.7 1.1-2.2A6 6 0 0 0 12 3z"/>',
  arrowDown: '<path d="M12 5v14m0 0-6-6m6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v4.5M12 16h.01"/>',
  resume: '<path d="M7.5 5.5v13l10.5-6.5z"/>',
  attach: '<path d="M19 11.5 12 18.5a4.6 4.6 0 0 1-6.5-6.5l7.4-7.4a3 3 0 0 1 4.3 4.3l-7.3 7.3a1.5 1.5 0 0 1-2.1-2.1l6.6-6.6"/>',
  file: '<path d="M13.5 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-10z"/><path d="M13.5 3.5v5h5"/>',
  settings:
    '<path d="M4.5 7h9M17.5 7h2M4.5 17h2M10.5 17h9"/>' +
    '<circle cx="15.5" cy="7" r="2"/><circle cx="8.5" cy="17" r="2"/>',
  image:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/>' +
    '<circle cx="9" cy="9.5" r="1.6"/><path d="m4 17.5 5-5 3.5 3.5 2.5-2.5 5 5"/>',
  power: '<path d="M12 3.5v8"/><path d="M7.2 6.6a7 7 0 1 0 9.6 0"/>',
  user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5c1.2-3.2 3.9-5 7-5s5.8 1.8 7 5"/>',
  globe:
    '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/>' +
    '<path d="M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5s1.1-6.1 3.4-8.5z"/>',
  spark: '<path d="M12 3.5 20.5 12 12 20.5 3.5 12z"/><path d="M12 8.5 15.5 12 12 15.5 8.5 12z" fill="currentColor" stroke="none"/>',
  code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-2.5-13-3 16"/>',
  layers: '<path d="m12 3 9 4.5-9 4.5-9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m8 10 3 2.5L8 15m5 0h3.5"/>',
  fork: '<circle cx="6" cy="5.5" r="2"/><circle cx="18" cy="7.5" r="2"/><circle cx="6" cy="18.5" r="2"/><path d="M6 7.5v9M18 9.5c0 4-12 2.5-12 7"/>',
  canvas: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M13.5 4.5v15M7 9h3.5M7 12.5h3.5"/>',
  slash: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M14.2 7.5 9.8 16.5"/>',
  style: '<path d="M4 17.5V20h2.5L17.8 8.7l-2.5-2.5z"/><path d="m13.8 7.7 2.5 2.5M14 4.5h6M17 4.5v3"/>',
  quote: '<path d="M10 8H5.5a1.5 1.5 0 0 0-1.5 1.5v3A1.5 1.5 0 0 0 5.5 14H8l-1.5 3.5h2.2L10.5 14V9.5A1.5 1.5 0 0 0 10 8zm9 0h-4.5A1.5 1.5 0 0 0 13 9.5v3a1.5 1.5 0 0 0 1.5 1.5h2.5L15.5 17.5h2.2L19.5 14V9.5A1.5 1.5 0 0 0 19 8z"/>',
  keyboard: '<rect x="3" y="6" width="18" height="12" rx="2.2"/><path d="M7 10h.01M10.5 10h.01M14 10h.01M17 10h.01M7 13h.01M17 13h.01M9.5 14.5h5"/>',
};
