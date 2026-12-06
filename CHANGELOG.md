# Changelog

## Unreleased

- Sidebar log: a saved window that is not back in the sidebar after Roam starts is logged with the
  reason, as `Not restored [[Page]]: not found in the graph`. A window whose page or block was not
  found is looked for again 20 seconds later, and a line says so if it is in the graph then.

- Debug log, kept on this computer and never written to the graph: the last 200 things the extension
  did with the sidebar (each start, restore, save and quit) with the time and the windows. Read it in
  the developer console: `JSON.parse(localStorage['persistent-sidebar-debug:hosted:<graph>'])`.

- A window that Roam takes back right after the restore added it (no error, but not in the sidebar)
  now counts as not restored: the save keeps it and the restore tries again, where before the save
  could lose it.

- Sidebar log: pinning and unpinning a window is logged too, as `Pinned [[Page]]` and `Unpinned [[Page]]`.

## 0.1.0

- First release. Keeps every window in the right sidebar, with its order and whether it's collapsed or
  pinned, and whether the sidebar is open, and puts them back when Roam starts again.
- Optional sidebar log: every window opened in or closed from the sidebar, with the time, under a block
  for the day that links to the daily note. Goes to the page Sidebar Log, or one you name in settings.
  Search text is written as code, so it links to nothing.
