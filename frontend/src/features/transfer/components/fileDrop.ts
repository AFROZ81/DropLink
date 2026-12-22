import { isValidFileName } from "../model/transferContracts";

export type FileDropFailure = "unsupported" | "directory" | "invalid-file";
export type FileDropResult = { readonly files: readonly File[]; readonly failure: null } | { readonly files: null; readonly failure: FileDropFailure };

interface FileDropItem {
  readonly kind: string;
  getAsFile(): File | null;
  webkitGetAsEntry?: () => { readonly isDirectory: boolean } | null;
}

/** Validates the complete dropped item list without reading files or traversing directories. */
export function droppedFiles(items: ArrayLike<FileDropItem> | null, files: ArrayLike<File> | null): FileDropResult {
  if (!items || !files || items.length === 0 || files.length === 0 || items.length !== files.length) return { files: null, failure: "unsupported" };
  const selected: File[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || item.kind !== "file") return { files: null, failure: "unsupported" };
    if (item.webkitGetAsEntry) {
      const entry = item.webkitGetAsEntry();
      if (!entry || entry.isDirectory) return { files: null, failure: "directory" };
    }
    const file = item.getAsFile();
    if (!file || file !== files[index]) return { files: null, failure: "unsupported" };
    if (!isValidFileName(file.name) || !Number.isSafeInteger(file.size) || file.size < 0 || !Number.isSafeInteger(file.lastModified) ||
        typeof file.type !== "string" || (file.type.length > 0 && !/^[\x20-\x7e]{1,127}$/u.test(file.type)))
      return { files: null, failure: "invalid-file" };
    selected.push(file);
  }
  return { files: Object.freeze(selected), failure: null };
}

export function fileDropFailureMessage(failure: FileDropFailure): string {
  switch (failure) {
    case "unsupported": return "One or more items could not be selected as files. Choose files from your device.";
    case "directory": return "Folders cannot be shared. Choose individual files instead.";
    case "invalid-file": return "One or more files have unsupported names or metadata.";
  }
}
