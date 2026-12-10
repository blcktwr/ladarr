import { FileText, FileVideo } from 'lucide-react';
import type { TreeNode } from 'nebula';
import { formatBytes } from './format.ts';

// The files of the torrent as a tree: the folders keep their files, and each level shows its files before its folders.
// The folder with the name of the torrent is left out. With choices, the files that are not in it are disabled.
export function torrentTree(name: string, files: { path: string; sizeBytes: number | null }[], choices?: string[]): TreeNode[] {
  const items: TreeNode[] = [];
  const folders = new Map<string, TreeNode>();
  for (const file of files) {
    const parts = file.path.split('/');
    const start = parts.length > 1 && parts[0] === name ? 1 : 0;
    let children = items;
    for (let index = start; index < parts.length - 1; index++) {
      const key = parts.slice(0, index + 1).join('/');
      let folder = folders.get(key);
      if (!folder) {
        folder = { key, name: parts[index]!, children: [] };
        folders.set(key, folder);
        children.push(folder);
      }
      children = folder.children!;
    }
    children.push({
      key: file.path,
      name: parts[parts.length - 1]!,
      size: file.sizeBytes === null ? undefined : formatBytes(file.sizeBytes),
      icon: /\.(mkv|mp4|m4v|avi|mov|wmv|ts|webm)$/i.test(file.path) ? <FileVideo /> : <FileText />,
      disabled: choices && !choices.includes(file.path),
    });
  }
  const filesFirst = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => Number(a.children !== undefined) - Number(b.children !== undefined));
    for (const node of nodes) if (node.children) filesFirst(node.children);
  };
  filesFirst(items);
  return items;
}
