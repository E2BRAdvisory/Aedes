/** Helpers for drag and drop of files (Files tab drop zone and the Spatium tile drop target). */

/** True when the drag carries files (not text or a link): only those are handled. */
export function hasFiles(dt: DataTransfer | null): boolean {
  if (dt === null) return false;
  return Array.from(dt.types).includes('Files');
}

interface EntryLike {
  isDirectory?: boolean;
}
interface ItemLike {
  kind: string;
  getAsFile(): File | null;
  webkitGetAsEntry?: () => EntryLike | null;
}

/** The files of a drop, folders excluded (a folder is not a file: reading it fails), in the order dropped. */
export function filesFromDataTransfer(dt: DataTransfer): File[] {
  const items = dt.items as unknown as ArrayLike<ItemLike> | undefined;
  if (items !== undefined && items.length > 0) {
    const out: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue;
      if (item.webkitGetAsEntry?.()?.isDirectory === true) continue;
      const file = item.getAsFile();
      if (file !== null) out.push(file);
    }
    return out;
  }
  return Array.from(dt.files);
}
