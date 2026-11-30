import { ApplicationError } from '@mio/foundation/errors';

export class PersonalFolderError extends ApplicationError {}

export type PersonalSelection =
  | { kind: 'folder'; folderId: string; revision: string }
  | { kind: 'file'; libraryItemId: string; revision: string };
export type PersonalTree = {
  roots: { kind: 'folder' | 'file'; id: string }[];
  folders: {
    id: string;
    parent_id: string | null;
    name: string;
    name_key: string;
    display_depth: number;
    revision: string;
    created_at: Date;
    updated_at: Date;
  }[];
  files: {
    id: string;
    folder_id: string | null;
    asset_id: string;
    name: string;
    name_key: string;
    revision: string;
    created_at: Date;
    updated_at: Date;
    source_kind: string | null;
    source_id: string | null;
  }[];
};
