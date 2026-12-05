import {
  Vault,
  Notice,
  TFile,
  normalizePath,
  base64ToArrayBuffer,
  arrayBufferToBase64,
} from "obsidian";
import GithubClient, {
  GetTreeResponseItem,
  NewTreeRequestItem,
  RepoContent,
} from "./github/client";
import MetadataStore, {
  FileMetadata,
  Metadata,
  MANIFEST_FILE_NAME,
} from "./metadata-store";
import EventsListener from "./events-listener";
import MediaSync, { MAX_REPOSITORY_FILE_SIZE } from "./media-sync";
import ImageShrinker from "./image-shrink";
import { GitHubSyncSettings } from "./settings/settings";
import Logger, { LOG_FILE_NAME } from "./logger";
import {
  decodeBase64String,
  differOnlyByFormatting,
  gitBlobSHA,
  isMediaFile,
  textToArrayBuffer,
} from "./utils";
import GitHubSyncPlugin from "./main";
import { mergeTexts } from "./merge";
import { BlobReader, Entry, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js";

interface SyncAction {
  type: "upload" | "download" | "delete_local" | "delete_remote";
  filePath: string;
}

export interface ConflictFile {
  filePath: string;
  remoteContent: string;
  localContent: string;
}

export interface ConflictResolution {
  filePath: string;
  content: string;
  // The local text the resolution was made from. If the file no longer has
  // it when the resolution is written, the edits since are merged into it.
  localContent?: string;
}

type OnConflictsCallback = (
  conflicts: ConflictFile[],
) => Promise<ConflictResolution[]>;

export default class SyncManager {
  private metadataStore: MetadataStore;
  private client: GithubClient;
  private eventsListener: EventsListener;
  private mediaSync: MediaSync;
  private images: ImageShrinker;
  // Files of the repository as the last sync read them
  private lastTree: { [key: string]: GetTreeResponseItem } = {};
  // Files too large for the repository, as the current sync round found them
  private oversized = new Set<string>();
  // Files said to be too large, by path and size, so that it's said once
  private toldOversized = new Set<string>();
  private syncIntervalId: number | null = null;

  // Use to track if syncing is in progress, this ideally
  // prevents multiple syncs at the same time and creation
  // of messy conflicts.
  private syncing: boolean = false;

  constructor(
    private vault: Vault,
    private settings: GitHubSyncSettings,
    private onConflicts: OnConflictsCallback,
    private logger: Logger,
  ) {
    this.metadataStore = new MetadataStore(this.vault);
    this.client = new GithubClient(this.settings, this.logger);
    this.eventsListener = new EventsListener(
      this.vault,
      this.metadataStore,
      this.settings,
      this.logger,
    );
    this.images = new ImageShrinker(this.vault, this.settings, this.logger);
    this.mediaSync = new MediaSync(
      this.vault,
      this.settings,
      this.client,
      this.logger,
      (filePath) => this.images.mayShrink(filePath),
    );
  }

  /**
   * Returns true if the local vault root is empty.
   */
  private async vaultIsEmpty(): Promise<boolean> {
    const { files, folders } = await this.vault.adapter.list(
      this.vault.getRoot().path,
    );
    // There are files or folders in the vault dir
    return (
      files.length === 0 ||
      // We filter out the config dir since is always present so it's fine if we find it.
      folders.filter((f) => f !== this.vault.configDir).length === 0
    );
  }

  /**
   * Handles first sync with remote and local.
   * This fails if neither remote nor local folders are empty.
   */
  async firstSync() {
    if (this.syncing) {
      this.logger.info("First sync already in progress");
      // We're already syncing, nothing to do
      return;
    }

    this.syncing = true;
    try {
      await this.firstSyncImpl();
    } catch (err) {
      this.syncing = false;
      throw err;
    }
    this.syncing = false;
  }

  private async firstSyncImpl() {
    await this.logger.info("Starting first sync");
    let repositoryIsEmpty = false;
    let res: RepoContent;
    let files: {
      [key: string]: GetTreeResponseItem;
    } = {};
    let treeSha: string = "";
    let headSha: string = "";
    try {
      headSha = await this.client.getBranchHeadSha();
      res = await this.client.getRepoContent({ ref: headSha });
      files = res.files;
      treeSha = res.sha;
    } catch (err) {
      // 409 is returned in case the remote repo has been just created
      // and contains no files.
      // 404 instead is returned in case there are no files.
      // Either way we can handle both by commiting a new empty manifest.
      if (err.status !== 409 && err.status !== 404) {
        this.syncing = false;
        throw err;
      }
      // The repository is bare, meaning it has no tree, no commits and no branches
      repositoryIsEmpty = true;
    }

    if (repositoryIsEmpty) {
      await this.logger.info("Remote repository is empty");
      // Since the repository is completely empty we need to create a first commit.
      // We can't create that by going throught the normal sync process since the
      // API doesn't let us create a new tree when the repo is empty.
      // So we create a the manifest file as the first commit, since we're going
      // to create that in any case right after this.
      const buffer = await this.vault.adapter.readBinary(
        normalizePath(`${this.vault.configDir}/${MANIFEST_FILE_NAME}`),
      );
      await this.client.createFile({
        path: `${this.vault.configDir}/${MANIFEST_FILE_NAME}`,
        content: arrayBufferToBase64(buffer),
        message: "First sync",
        retry: true,
      });
      // Now get the repo content again cause we know for sure it will return a
      // valid sha that we can use to create the first sync commit.
      headSha = await this.client.getBranchHeadSha({ retry: true });
      res = await this.client.getRepoContent({ ref: headSha, retry: true });
      files = res.files;
      treeSha = res.sha;
    }

    const vaultIsEmpty = await this.vaultIsEmpty();

    if (!repositoryIsEmpty && !vaultIsEmpty) {
      // Both have files, we can't sync, show error
      await this.logger.error("Both remote and local have files, can't sync");
      throw new Error("Both remote and local have files, can't sync");
    } else if (repositoryIsEmpty) {
      // Remote has no files and no manifest, let's just upload whatever we have locally.
      // This is fine even if the vault is empty.
      // The most important thing at this point is that the remote manifest is created.
      await this.firstSyncFromLocal(files, treeSha, headSha);
    } else {
      // Local has no files and there's no manifest in the remote repo.
      // Let's download whatever we have in the remote repo.
      // This is fine even if the remote repo is empty.
      // In this case too the important step is that the remote manifest is created.
      await this.firstSyncFromRemote(files, treeSha, headSha);
    }
  }

  /**
   * Handles first sync with the remote repository.
   * This must be called in case there are no files in the local content dir while
   * remote has files in the repo content dir but no manifest file.
   *
   * @param files All files in the remote repository, including those not in its content dir.
   * @param treeSha The SHA of the tree in the remote repository.
   * @param headSha The SHA of the commit the tree belongs to.
   */
  private async firstSyncFromRemote(
    files: { [key: string]: GetTreeResponseItem },
    treeSha: string,
    headSha: string,
  ) {
    await this.logger.info("Starting first sync from remote files");

    // We want to avoid getting throttled by GitHub, so instead of making a request for each
    // file we download the whole repository as a ZIP file and extract it in the vault.
    // We exclude config dir files if the user doesn't want to sync those.
    const zipBuffer = await this.client.downloadRepositoryArchive();
    const zipBlob = new Blob([zipBuffer]);
    const reader = new ZipReader(new BlobReader(zipBlob));
    const entries = await reader.getEntries();

    await this.logger.info("Extracting files from ZIP", {
      length: entries.length,
    });

    await Promise.all(
      entries.map(async (entry: Entry) => {
        // All repo ZIPs contain a root directory that contains all the content
        // of that repo, we need to ignore that directory so we strip the first
        // folder segment from the path
        const pathParts = entry.filename.split("/");
        const targetPath =
          pathParts.length > 1 ? pathParts.slice(1).join("/") : entry.filename;

        if (targetPath === "") {
          // Must be the root folder, skip it.
          // This is really important as that would lead us to try and
          // create the folder "/" and crash Obsidian
          return;
        }

        const inConfigDir =
          targetPath === this.vault.configDir ||
          targetPath.startsWith(`${this.vault.configDir}/`);
        if (
          inConfigDir &&
          (!this.settings.syncConfigDir ||
            targetPath === `${this.vault.configDir}/${MANIFEST_FILE_NAME}` ||
            this.isInternal(targetPath))
        ) {
          // The metadata file is rebuilt locally, not downloaded
          await this.logger.info("Skipped config", { targetPath });
          return;
        }
        if (
          !inConfigDir &&
          targetPath.split("/").some((part) => part.startsWith("."))
        ) {
          // Hidden files and folders, like .github, stay in the repository.
          // Users can't edit them in Obsidian anyway.
          await this.logger.info("Skipping hidden path", targetPath);
          return;
        }

        if (entry.directory) {
          const normalizedPath = normalizePath(targetPath);
          await this.vault.adapter.mkdir(normalizedPath);
          await this.logger.info("Created directory", {
            normalizedPath,
          });
          return;
        }

        if (targetPath === `${this.vault.configDir}/${LOG_FILE_NAME}`) {
          // We don't want to download the log file if the user synced it in the past.
          // This is necessary because in the past we forgot to ignore the log file
          // from syncing if the user enabled configs sync.
          // To avoid downloading it we ignore it if still present in the remote repo.
          return;
        }

        const writer = new Uint8ArrayWriter();
        await entry.getData!(writer);
        const data = await writer.getData();
        const dir = targetPath.split("/").splice(0, -1).join("/");
        if (dir !== "") {
          const normalizedDir = normalizePath(dir);
          await this.vault.adapter.mkdir(normalizedDir);
          await this.logger.info("Created directory", {
            normalizedDir,
          });
        }

        const normalizedPath = normalizePath(targetPath);
        await this.vault.adapter.writeBinary(normalizedPath, data);
        await this.logger.info("Written file", {
          normalizedPath,
        });
        this.metadataStore.data.files[normalizedPath] = {
          path: normalizedPath,
          sha: (files[normalizedPath] ?? files[targetPath])?.sha ?? null,
          dirty: false,
          justDownloaded: true,
          lastModified: Date.now(),
        };
        await this.metadataStore.save();
      }),
    );

    await this.logger.info("Extracted zip");

    const newTreeFiles = Object.keys(files)
      .map((filePath: string) => ({
        path: files[filePath].path,
        mode: files[filePath].mode,
        type: files[filePath].type,
        sha: files[filePath].sha,
      }))
      .reduce(
        (
          acc: { [key: string]: NewTreeRequestItem },
          item: NewTreeRequestItem,
        ) => ({ ...acc, [item.path]: item }),
        {},
      );
    // Upload files that are in the manifest but not in the tree.
    const manifestPath = `${this.vault.configDir}/${MANIFEST_FILE_NAME}`;
    const uploads = Object.keys(this.metadataStore.data.files).filter(
      (filePath: string) =>
        !(filePath in files) &&
        filePath !== manifestPath &&
        !this.metadataStore.data.files[filePath].deleted,
    );
    if (!(await this.commitSync(newTreeFiles, treeSha, headSha, uploads))) {
      throw new Error("The repository changed during the first sync, try again");
    }
  }

  /**
   * Handles first sync with the remote repository.
   * This must be called in case there are no files in the remote repo and no manifest while
   * local vault has files and a manifest.
   *
   * @param files All files in the remote repository
   * @param treeSha The SHA of the tree in the remote repository.
   * @param headSha The SHA of the commit the tree belongs to.
   */
  private async firstSyncFromLocal(
    files: { [key: string]: GetTreeResponseItem },
    treeSha: string,
    headSha: string,
  ) {
    await this.logger.info("Starting first sync from local files");
    const newTreeFiles = Object.keys(files)
      .map((filePath: string) => ({
        path: files[filePath].path,
        mode: files[filePath].mode,
        type: files[filePath].type,
        sha: files[filePath].sha,
      }))
      .reduce(
        (
          acc: { [key: string]: NewTreeRequestItem },
          item: NewTreeRequestItem,
        ) => ({ ...acc, [item.path]: item }),
        {},
      );
    const manifestPath = `${this.vault.configDir}/${MANIFEST_FILE_NAME}`;
    const uploads = Object.keys(this.metadataStore.data.files).filter(
      // We should not try to sync deleted files, this can happen when
      // the user renames or deletes files after enabling the plugin but
      // before syncing for the first time
      (filePath: string) =>
        filePath !== manifestPath &&
        !this.metadataStore.data.files[filePath].deleted,
    );
    if (!(await this.commitSync(newTreeFiles, treeSha, headSha, uploads))) {
      throw new Error("The repository changed during the first sync, try again");
    }
  }

  /**
   * Syncs local and remote folders.
   * @returns
   */
  async sync() {
    if (this.syncing) {
      this.logger.info("Sync already in progress");
      // We're already syncing, nothing to do
      return;
    }

    const notice = new Notice("Syncing...");
    this.syncing = true;
    try {
      // New photos shrink before they're uploaded. It never throws.
      await this.images.run(this.newImages());
      // A commit that lands on GitHub while we sync makes ours fail instead of
      // reverting it, so we start over on top of it.
      let done = false;
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        done = await this.syncImpl();
      }
      if (!done) {
        throw new Error("The repository kept changing during sync, try again");
      }
      // Videos, audio and large files, once the notes are safe. It never
      // throws.
      await this.mediaSync.sync(this.lastTree);
      // Folders emptied by deletions and moves, here or on another device.
      // It never throws.
      await this.removeEmptyFolders();
      // Shown only if sync doesn't fail
      new Notice("Sync successful", 5000);
    } catch (err) {
      // Show the error to the user, it's not automatically dismissed to make sure
      // the user sees it.
      new Notice(`Error syncing. ${err}`);
    }
    this.syncing = false;
    notice.hide();
  }

  /**
   * Runs one sync round.
   * @returns false if the branch moved while syncing and nothing was committed
   */
  private async syncImpl(): Promise<boolean> {
    await this.logger.info("Starting sync");
    // The whole round works on this commit: its tree is the base of our
    // commit and the commit itself is its parent.
    const headSha = await this.client.getBranchHeadSha({ retry: true });
    const { files, sha: treeSha } = await this.client.getRepoContent({
      ref: headSha,
      retry: true,
    });
    this.lastTree = files;
    const manifest = files[`${this.vault.configDir}/${MANIFEST_FILE_NAME}`];

    if (manifest === undefined) {
      await this.logger.error("Remote manifest is missing", { files, treeSha });
      throw new Error("Remote manifest is missing");
    }

    if (
      Object.keys(files).contains(`${this.vault.configDir}/${LOG_FILE_NAME}`)
    ) {
      // We don't want to download the log file if the user synced it in the past.
      // This is necessary because in the past we forgot to ignore the log file
      // from syncing if the user enabled configs sync.
      // To avoid downloading it we delete it if still around.
      delete files[`${this.vault.configDir}/${LOG_FILE_NAME}`];
    }

    const blob = await this.client.getBlob({ sha: manifest.sha });
    const remoteMetadata: Metadata = JSON.parse(
      decodeBase64String(blob.content),
    );
    const remoteFiles = this.remoteState(remoteMetadata.files, files);

    // A note that Obsidian only reformatted here is no conflict: the remote
    // version takes its place, whatever the conflict handling.
    const conflicts: ConflictFile[] = [];
    const reformatted: string[] = [];
    // The versions last synced here of the conflicting notes, null if unknown
    const bases = new Map<string, string | null>();
    for (const conflict of await this.findConflicts(remoteFiles)) {
      if (this.mergeable(conflict.filePath)) {
        bases.set(
          conflict.filePath,
          await this.lastSyncedText(conflict.filePath),
        );
      }
      if (this.onlyReformatted(conflict, bases.get(conflict.filePath))) {
        reformatted.push(conflict.filePath);
      } else {
        conflicts.push(conflict);
      }
    }

    // We treat every resolved conflict as an upload SyncAction, mainly cause
    // the user has complete freedom on the edits they can apply to the conflicting files.
    // So when a conflict is resolved we change the file locally and upload it.
    // That solves the conflict.
    let conflictActions: SyncAction[] = [];
    // We keep track of the conflict resolutions cause we want to update the file
    // locally only when we're sure the sync was successul. That happens after we
    // commit the sync.
    let conflictResolutions: ConflictResolution[] = [];

    if (conflicts.length > 0) {
      await this.logger.warn("Found conflicts", conflicts);
      if (this.settings.conflictHandling === "merge") {
        ({ conflictActions, conflictResolutions } = await this.mergeConflicts(
          conflicts,
          remoteFiles,
          files,
          bases,
        ));
      } else if (this.settings.conflictHandling === "ask") {
        // Here we block the sync process until the user has resolved all the conflicts
        conflictResolutions = (await this.onConflicts(conflicts)).map(
          (resolution: ConflictResolution) => ({
            ...resolution,
            localContent: conflicts.find(
              (c) => c.filePath === resolution.filePath,
            )?.localContent,
          }),
        );
        conflictActions = conflictResolutions.map(
          (resolution: ConflictResolution) => {
            return { type: "upload", filePath: resolution.filePath };
          },
        );
      } else if (this.settings.conflictHandling === "overwriteLocal") {
        // The user explicitly wants to always overwrite the local file
        // in case of conflicts so we just download the remote file to solve it

        // It's not necessary to set conflict resolutions as the content the
        // user expect must be the content of the remote file with no changes.
        conflictActions = conflicts.map((conflict: ConflictFile) => {
          return { type: "download", filePath: conflict.filePath };
        });
        // The local versions have real edits, so they're kept next to the
        // files, where a download really replaces one. Hidden files, like
        // the config dir, are no notes to keep versions of.
        for (const { filePath } of conflicts) {
          if (
            files[filePath] !== undefined &&
            !filePath.split("/").some((part) => part.startsWith("."))
          ) {
            await this.keepLocalVersion(filePath);
          }
        }
      } else if (this.settings.conflictHandling === "overwriteRemote") {
        // The user explicitly wants to always overwrite the remote file
        // in case of conflicts so we just upload the remote file to solve it.

        // It's not necessary to set conflict resolutions as the content the
        // user expect must be the content of the local file with no changes.
        conflictActions = conflicts.map((conflict: ConflictFile) => {
          return { type: "upload", filePath: conflict.filePath };
        });
      }
    }
    if (reformatted.length > 0) {
      await this.logger.info("Only reformatted locally", reformatted);
      for (const filePath of reformatted) {
        // Like a file that didn't change here at all
        conflictActions.push({
          type: remoteFiles[filePath].deleted ? "delete_local" : "download",
          filePath,
        });
      }
    }

    const remotePaths = new Set(Object.keys(files));
    this.oversized.clear();
    const actions: SyncAction[] = [];
    for (const action of [
      ...(await this.determineSyncActions(
        remoteFiles,
        this.metadataStore.data.files,
        conflictActions.map((action) => action.filePath),
      )),
      ...conflictActions,
    ]) {
      if (
        (action.type === "upload" || action.type === "delete_remote") &&
        this.isLocalOnly(action.filePath, remotePaths)
      ) {
        // Media created on this device stay on it. Media that came from the
        // repository sync as usual.
        continue;
      }
      if (
        action.type === "upload" &&
        !conflictResolutions.some((r) => r.filePath === action.filePath) &&
        (await this.isOversized(action.filePath))
      ) {
        // Too large for the repository, and not for the release: it stays on
        // this device, and if the repository has an older version, that
        // stays there.
        continue;
      }
      actions.push(action);
    }

    if (actions.length === 0) {
      // Nothing to sync
      await this.logger.info("Nothing to sync");
      return true;
    }
    await this.logger.info("Actions to sync", actions);

    const newTreeFiles: { [key: string]: NewTreeRequestItem } = Object.keys(
      files,
    )
      .map((filePath: string) => ({
        path: files[filePath].path,
        mode: files[filePath].mode,
        type: files[filePath].type,
        sha: files[filePath].sha,
      }))
      .reduce(
        (
          acc: { [key: string]: NewTreeRequestItem },
          item: NewTreeRequestItem,
        ) => ({ ...acc, [item.path]: item }),
        {},
      );

    // Uploaded files are read when committing, see commitSync.
    const uploads: string[] = [];
    for (const action of actions) {
      if (action.type === "upload") {
        uploads.push(action.filePath);
      } else if (
        action.type === "delete_remote" &&
        newTreeFiles[action.filePath] !== undefined
      ) {
        // A file can be listed in the remote metadata and yet be missing
        // from the repository; then there is nothing to delete.
        newTreeFiles[action.filePath].sha = null;
      }
    }

    // Download files and delete local files
    await Promise.all([
      ...actions
        .filter((action) => action.type === "download")
        .map(async (action: SyncAction) => {
          const file = files[action.filePath];
          if (file === undefined) {
            await this.logger.warn(
              "Skipped download, file missing from repository",
              action.filePath,
            );
            return;
          }
          await this.downloadFile(
            file,
            remoteFiles[action.filePath]?.lastModified ?? Date.now(),
          );
        }),
      ...actions
        .filter((action) => action.type === "delete_local")
        .map(async (action: SyncAction) => {
          await this.deleteLocalFile(action.filePath);
        }),
    ]);

    return await this.commitSync(
      newTreeFiles,
      treeSha,
      headSha,
      uploads,
      conflictResolutions,
    );
  }

  /**
   * Remote file states as the repository has them now.
   *
   * The remote metadata only knows what synced through this plugin. Files
   * changed in the repository by other means (by hand on GitHub, by another
   * tool) are checked against the tree, so they are downloaded too.
   *
   * @param recorded File states from the remote metadata
   * @param tree All files in the repository
   */
  private remoteState(
    recorded: { [key: string]: FileMetadata },
    tree: { [key: string]: GetTreeResponseItem },
  ): { [key: string]: FileMetadata } {
    const now = Date.now();
    const state: { [key: string]: FileMetadata } = { ...recorded };
    const manifestPath = `${this.vault.configDir}/${MANIFEST_FILE_NAME}`;
    // Hidden paths, like the config dir, only sync through the metadata.
    const hidden = (filePath: string) =>
      filePath.split("/").some((part) => part.startsWith("."));
    for (const [filePath, file] of Object.entries(tree)) {
      if (filePath === manifestPath || hidden(filePath)) {
        continue;
      }
      const entry = state[filePath];
      if (entry === undefined || entry.deleted) {
        state[filePath] = {
          path: filePath,
          sha: file.sha,
          dirty: false,
          justDownloaded: false,
          lastModified: now,
        };
      } else if (entry.sha !== file.sha) {
        state[filePath] = { ...entry, sha: file.sha, lastModified: now };
      }
    }
    for (const [filePath, entry] of Object.entries(state)) {
      if (
        filePath !== manifestPath &&
        !hidden(filePath) &&
        !entry.deleted &&
        entry.sha !== null &&
        !(filePath in tree)
      ) {
        // Recorded as synced, yet gone from the repository. No SHA: an
        // unchanged local file must not look identical to it.
        state[filePath] = { ...entry, sha: null, deleted: true, deletedAt: now };
      }
    }
    return state;
  }

  /**
   * Whether filePath stays out of the repository: video and audio synced
   * through the release, and media created on this device that stays on it.
   * @param remotePaths Paths of the files in the repository
   */
  private isLocalOnly(filePath: string, remotePaths: Set<string>): boolean {
    if (remotePaths.has(filePath)) {
      // Already in the repository: it syncs as usual
      return false;
    }
    // A new photo waiting to be shrunk is uploaded by a later sync
    return (
      this.images.isDeferred(filePath) ||
      this.oversized.has(filePath) ||
      this.staysLocal(filePath)
    );
  }

  /**
   * Whether filePath is too large to upload. The first time, says so.
   */
  private async isOversized(filePath: string): Promise<boolean> {
    const stat = await this.vault.adapter.stat(normalizePath(filePath));
    if (stat === null || stat.size <= MAX_REPOSITORY_FILE_SIZE) {
      return false;
    }
    this.oversized.add(filePath);
    const key = `${filePath}\n${stat.size}`;
    if (!this.toldOversized.has(key)) {
      this.toldOversized.add(key);
      await this.logger.warn("Too large for GitHub", {
        filePath,
        size: stat.size,
      });
      new Notice(
        `Not syncing ${filePath}: GitHub takes files up to 100 MB. It stays on this device.`,
        10000,
      );
    }
    return true;
  }

  /**
   * Whether filePath never goes to the repository: video and audio synced
   * through the release, and media kept on this device.
   */
  private staysLocal(filePath: string): boolean {
    return (
      this.mediaSync.manages(filePath) ||
      (this.settings.keepMediaLocal &&
        isMediaFile(filePath, this.settings.mediaExtensions))
    );
  }

  /**
   * Whether filePath is a file of the plugin's own that never syncs as a note.
   */
  private isInternal(filePath: string): boolean {
    return (
      this.mediaSync.isInternal(filePath) || this.images.isInternal(filePath)
    );
  }

  /**
   * Images added on this device and not uploaded yet, the ones to shrink.
   * Downloaded files are never among them.
   */
  private newImages(): string[] {
    return Object.values(this.metadataStore.data.files)
      .filter(
        (file) =>
          file.sha === null &&
          !file.deleted &&
          this.images.handles(file.path) &&
          !this.staysLocal(file.path),
      )
      .map((file) => file.path);
  }

  /**
   * Finds conflicts between local and remote files.
   * @param filesMetadata Remote files metadata
   * @returns List of object containing file path, remote and local content of conflicting files
   */
  async findConflicts(filesMetadata: {
    [key: string]: FileMetadata;
  }): Promise<ConflictFile[]> {
    const commonFiles = Object.keys(filesMetadata).filter(
      (key) => key in this.metadataStore.data.files,
    );
    if (commonFiles.length === 0) {
      return [];
    }

    const conflicts = await Promise.all(
      commonFiles.map(async (filePath: string) => {
        if (filePath === `${this.vault.configDir}/${MANIFEST_FILE_NAME}`) {
          // The manifest file is only internal, the user must not
          // handle conflicts for this
          return null;
        }
        const remoteFile = filesMetadata[filePath];
        const localFile = this.metadataStore.data.files[filePath];
        if (remoteFile.deleted && localFile.deleted) {
          return null;
        }
        if (localFile.deleted) {
          // Deleted or moved in Obsidian: there is no local content to show,
          // determineSyncActions decides by time which side wins.
          return null;
        }
        const actualLocalSHA = await this.calculateSHA(filePath);
        if (actualLocalSHA === null) {
          // Gone without a delete event, see determineSyncActions.
          return null;
        }
        const remoteFileHasBeenModifiedSinceLastSync =
          remoteFile.sha !== localFile.sha;
        const localFileHasBeenModifiedSinceLastSync =
          actualLocalSHA !== localFile.sha;
        // This is an unlikely case. If the user manually edits
        // the local file so that's identical to the remote one,
        // but the local metadata SHA is different we don't want
        // to show a conflict.
        // Since that would show two identical files.
        // Checking for this prevents showing a non conflict to the user.
        const actualFilesAreDifferent = remoteFile.sha !== actualLocalSHA;
        if (
          remoteFileHasBeenModifiedSinceLastSync &&
          localFileHasBeenModifiedSinceLastSync &&
          actualFilesAreDifferent
        ) {
          return filePath;
        }
        return null;
      }),
    );

    return await Promise.all(
      conflicts
        .filter((filePath): filePath is string => filePath !== null)
        .map(async (filePath: string) => {
          // Load contents in parallel
          const [remoteContent, localContent] = await Promise.all([
            await (async () => {
              const remoteFile = filesMetadata[filePath];
              if (remoteFile.deleted || !remoteFile.sha) {
                // Deleted remotely while edited here
                return "";
              }
              const res = await this.client.getBlob({
                sha: filesMetadata[filePath].sha!,
                retry: true,
                maxRetries: 1,
              });
              return decodeBase64String(res.content);
            })(),
            // Only the conflict view, the check for a reformatted note and
            // the merge need the local text. Reading a binary file as text
            // fails on iOS, which must not stop a sync that isn't going to
            // show it.
            this.settings.conflictHandling === "ask" || this.mergeable(filePath)
              ? await this.vault.adapter.read(normalizePath(filePath))
              : "",
          ]);
          return {
            filePath,
            remoteContent,
            localContent,
          };
        }),
    );
  }

  /**
   * Whether the local version of a conflicting note differs from the version
   * last synced only by formatting, like a table Obsidian padded when a cell
   * was touched. Anything we can't tell counts as a real edit.
   */
  private onlyReformatted(
    conflict: ConflictFile,
    base: string | null | undefined,
  ): boolean {
    return (
      conflict.filePath.endsWith(".md") &&
      typeof base === "string" &&
      differOnlyByFormatting(base, conflict.localContent)
    );
  }

  /**
   * Whether a conflicting file is text that can be merged line by line:
   * notes and plain text. Canvases and other JSON could come out broken.
   */
  private mergeable(filePath: string): boolean {
    const name = filePath.toLowerCase();
    return name.endsWith(".md") || name.endsWith(".txt");
  }

  /**
   * The version of a file last synced on this device, as text, null if there
   * is none or it can't be fetched.
   */
  private async lastSyncedText(filePath: string): Promise<string | null> {
    const sha = this.metadataStore.data.files[filePath]?.sha;
    if (!sha) {
      return null;
    }
    try {
      const blob = await this.client.getBlob({
        sha,
        retry: true,
        maxRetries: 1,
      });
      return decodeBase64String(blob.content);
    } catch (err) {
      await this.logger.warn("Couldn't get the last synced version", {
        filePath,
        error: `${err}`,
      });
      return null;
    }
  }

  /**
   * Resolves conflicts without asking, for "Merge automatically".
   *
   * A note or text file edited here and on GitHub gets both edits, see
   * mergeTexts; if the same characters changed on both sides, both versions
   * of those lines stay in it, with a notice. A file deleted on GitHub while
   * edited here comes back with the edits. Any other file, a photo for
   * instance, takes the version on GitHub, and the one edited here is kept
   * next to it like "Overwrite local file" does.
   *
   * @param conflicts The conflicting files
   * @param remoteFiles Remote file states, see remoteState
   * @param files All files in the repository
   * @param bases The versions last synced here of the conflicting text files
   */
  private async mergeConflicts(
    conflicts: ConflictFile[],
    remoteFiles: { [key: string]: FileMetadata },
    files: { [key: string]: GetTreeResponseItem },
    bases: Map<string, string | null>,
  ): Promise<{
    conflictActions: SyncAction[];
    conflictResolutions: ConflictResolution[];
  }> {
    const conflictActions: SyncAction[] = [];
    const conflictResolutions: ConflictResolution[] = [];
    const merged: string[] = [];
    const bothKept: string[] = [];
    for (const { filePath, localContent, remoteContent } of conflicts) {
      const remote = remoteFiles[filePath];
      if (remote.deleted || !remote.sha || files[filePath] === undefined) {
        // Deleted on GitHub while edited here: the edits win
        conflictActions.push({ type: "upload", filePath });
        merged.push(filePath);
        continue;
      }
      if (this.mergeable(filePath)) {
        const result = mergeTexts(
          bases.get(filePath) ?? null,
          localContent,
          remoteContent,
        );
        conflictResolutions.push({
          filePath,
          content: result.text,
          localContent,
        });
        conflictActions.push({ type: "upload", filePath });
        (result.clean ? merged : bothKept).push(filePath);
        continue;
      }
      // Hidden files, like the config dir, are no notes to keep versions of
      if (!filePath.split("/").some((part) => part.startsWith("."))) {
        await this.keepLocalVersion(filePath);
      }
      conflictActions.push({ type: "download", filePath });
    }
    await this.logger.info("Merged conflicts", { merged, bothKept });
    for (const filePath of bothKept) {
      new Notice(
        `${filePath} changed in the same place here and on GitHub. ` +
          "Both versions of those lines are in the note, the one from " +
          "GitHub first.",
        15000,
      );
    }
    return { conflictActions, conflictResolutions };
  }

  /**
   * Writes the resolution of a conflict to the local file, once its upload
   * is committed. If the file was edited again since the resolution was made
   * from it, those edits are merged into the resolution rather than lost, and
   * go up at the next sync.
   */
  private async writeResolution(resolution: ConflictResolution) {
    const { filePath, content, localContent } = resolution;
    const file = this.vault.getAbstractFileByPath(normalizePath(filePath));
    if (localContent === undefined || !(file instanceof TFile)) {
      await this.vault.adapter.write(filePath, content);
      return;
    }
    await this.vault.process(file, (current: string) => {
      if (current === localContent) {
        return content;
      }
      return mergeTexts(localContent, current, content).text;
    });
  }

  /**
   * Keeps the local version of a file that the download of the remote one is
   * about to replace: it's saved next to it as `<name>（端末の版 <date>）`, the
   * way the auto-fix workflow names its copies of the versions on GitHub, and
   * uploaded like any new file.
   */
  private async keepLocalVersion(filePath: string) {
    const normalizedPath = normalizePath(filePath);
    const slash = normalizedPath.lastIndexOf("/");
    const name = normalizedPath.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    const prefix = `${normalizedPath.slice(0, slash + 1)}${dot > 0 ? name.slice(0, dot) : name}（端末の版 `;
    const suffix = `）${dot > 0 ? name.slice(dot) : ""}`;
    const sha = await this.calculateSHA(normalizedPath);
    // A sync that stopped before the download has left this version saved
    // already: another copy would only differ by its date.
    const { files } = await this.vault.adapter.list(
      normalizePath(normalizedPath.slice(0, slash + 1)),
    );
    let copyPath: string | null = null;
    for (const sibling of files) {
      if (
        sibling.startsWith(prefix) &&
        sibling.endsWith(suffix) &&
        (await this.calculateSHA(sibling)) === sha
      ) {
        copyPath = sibling;
        break;
      }
    }
    if (copyPath === null) {
      const d = new Date();
      const pad = (n: number) => `${n}`.padStart(2, "0");
      const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
      copyPath = `${prefix}${stamp}${suffix}`;
      // Never over another version saved in the same minute, here or on
      // another device
      for (
        let n = 2;
        copyPath in this.lastTree ||
        (await this.vault.adapter.exists(copyPath));
        n++
      ) {
        copyPath = `${prefix}${stamp} ${n}${suffix}`;
      }
      this.eventsListener.ownFile(copyPath);
      // Bytes, not text: reading a binary file as text fails on iOS
      await this.vault.adapter.writeBinary(
        copyPath,
        await this.vault.adapter.readBinary(normalizedPath),
      );
    }
    // Recorded as a new file here, not by its create event, which may fire
    // only after this sync has decided what to upload
    const known: FileMetadata | undefined =
      this.metadataStore.data.files[copyPath];
    if (known === undefined || known.deleted) {
      this.metadataStore.data.files[copyPath] = {
        path: copyPath,
        sha: null,
        dirty: true,
        justDownloaded: false,
        lastModified: Date.now(),
      };
      await this.metadataStore.save();
    }
    await this.logger.info("Kept the local version", { filePath, copyPath });
    new Notice(
      `${filePath} changed on GitHub too. Your version is kept as ${copyPath.slice(slash + 1)}.`,
      10000,
    );
  }

  /**
   * Determines which sync action to take for each file.
   *
   * @param remoteFiles All files in the remote repo
   * @param localFiles All files in the local vault
   * @param conflictFiles List of paths to files that have conflict with remote
   *
   * @returns List of SyncActions
   */
  async determineSyncActions(
    remoteFiles: { [key: string]: FileMetadata },
    localFiles: { [key: string]: FileMetadata },
    conflictFiles: string[],
  ) {
    let actions: SyncAction[] = [];

    const commonFiles = Object.keys(remoteFiles)
      .filter((filePath) => filePath in localFiles)
      // Remove conflicting files, we determine their actions in a different way
      .filter((filePath) => !conflictFiles.contains(filePath));

    // Get diff for common files
    await Promise.all(
      commonFiles.map(async (filePath: string) => {
        if (filePath === `${this.vault.configDir}/${MANIFEST_FILE_NAME}`) {
          // The manifest file must never trigger any action
          return;
        }

        const remoteFile = remoteFiles[filePath];
        const localFile = localFiles[filePath];
        if (remoteFile.deleted && localFile.deleted) {
          // Nothing to do
          return;
        }

        const localSHA = await this.calculateSHA(filePath);
        if (
          remoteFile.deleted &&
          !localFile.deleted &&
          localSHA !== null &&
          localSHA === localFile.sha
        ) {
          // Deleted on another device and unchanged here since the last sync.
          // A deletion keeps the SHA of what was deleted, so the check below
          // would take this copy for up to date.
          actions.push({ type: "delete_local", filePath: filePath });
          return;
        }
        if (remoteFile.sha === localSHA) {
          // If the remote file sha is identical to the actual sha of the local file
          // there are no actions to take.
          // We calculate the SHA at the moment instead of using the one stored in the
          // metadata file cause we update that only when the file is uploaded or downloaded.
          return;
        }

        if (localSHA === null && !localFile.deleted) {
          // The file is gone but Obsidian never reported a deletion, for example
          // it was removed outside the app. That is no reason to delete or
          // upload anything; we only bring back a newer remote version.
          if (!remoteFile.deleted && remoteFile.sha !== localFile.sha) {
            actions.push({ type: "download", filePath: filePath });
          }
          return;
        }

        if (remoteFile.deleted && !localFile.deleted) {
          if ((remoteFile.deletedAt as number) > localFile.lastModified) {
            actions.push({
              type: "delete_local",
              filePath: filePath,
            });
            return;
          } else if (
            localFile.lastModified > (remoteFile.deletedAt as number)
          ) {
            actions.push({ type: "upload", filePath: filePath });
            return;
          }
        }

        if (!remoteFile.deleted && localFile.deleted) {
          if (remoteFile.lastModified > (localFile.deletedAt as number)) {
            actions.push({ type: "download", filePath: filePath });
            return;
          } else if (
            (localFile.deletedAt as number) > remoteFile.lastModified
          ) {
            actions.push({
              type: "delete_remote",
              filePath: filePath,
            });
            return;
          }
        }

        if (remoteFile.deleted || localFile.deleted) {
          // Deleted on one side at the exact same time it changed on the other
          return;
        }

        // For non-deletion cases, if SHAs differ, we just need to check if local changed.
        // Conflicts are already filtered out so we can make this decision easily
        if (localSHA !== localFile.sha) {
          actions.push({ type: "upload", filePath: filePath });
          return;
        } else {
          actions.push({ type: "download", filePath: filePath });
          return;
        }
      }),
    );

    // Get diff for files in remote but not in local
    Object.keys(remoteFiles).forEach((filePath: string) => {
      const remoteFile = remoteFiles[filePath];
      const localFile = localFiles[filePath];
      if (localFile) {
        // Local file exists, we already handled it.
        // Skip it.
        return;
      }
      if (remoteFile.deleted) {
        // Remote is deleted but we don't have it locally.
        // Nothing to do.
        // TODO: Maybe we need to remove remote reference too?
      } else {
        actions.push({ type: "download", filePath: filePath });
      }
    });

    // Get diff for files in local but not in remote
    for (const filePath of Object.keys(localFiles)) {
      const remoteFile = remoteFiles[filePath];
      const localFile = localFiles[filePath];
      if (remoteFile) {
        // Remote file exists, we already handled it.
        // Skip it.
        continue;
      }
      if (localFile.deleted) {
        // Local is deleted and remote doesn't exist.
        // Just remove the local reference.
      } else if (await this.vault.adapter.exists(normalizePath(filePath))) {
        actions.push({ type: "upload", filePath: filePath });
      }
    }

    if (!this.settings.syncConfigDir) {
      // Remove all actions that involve the config directory if the user doesn't want to sync it.
      // The manifest file is always synced.
      return actions.filter((action: SyncAction) => {
        return (
          !action.filePath.startsWith(this.vault.configDir) ||
          action.filePath === `${this.vault.configDir}/${MANIFEST_FILE_NAME}`
        );
      });
    }

    return actions;
  }

  /**
   * Calculates the SHA1 of a file given its content.
   * This is the same identical algoritm used by git to calculate
   * a blob's SHA.
   * @param filePath normalized path to file
   * @returns String containing the file SHA1 or null in case the file doesn't exist
   */
  async calculateSHA(filePath: string): Promise<string | null> {
    if (!(await this.vault.adapter.exists(filePath))) {
      // The file doesn't exist, can't calculate any SHA
      return null;
    }
    const contentBuffer = await this.vault.adapter.readBinary(filePath);
    return await gitBlobSHA(contentBuffer);
  }

  /**
   * Creates a new sync commit in the remote repository.
   *
   * Local metadata changes only once GitHub has accepted the commit, so a
   * failed sync leaves every upload pending for the next one.
   *
   * @param treeFiles Updated list of files in the remote tree
   * @param baseTreeSha sha of the tree to use as base for the new tree
   * @param parentSha sha of the commit the tree was read from
   * @param uploads paths of the local files to upload
   * @param conflictResolutions list of conflicts between remote and local files
   * @returns false if the branch moved since parentSha and nothing was committed
   */
  async commitSync(
    treeFiles: { [key: string]: NewTreeRequestItem },
    baseTreeSha: string,
    parentSha: string,
    uploads: string[],
    conflictResolutions: ConflictResolution[] = [],
  ): Promise<boolean> {
    const syncTime = Date.now();
    const remotePaths = new Set(Object.keys(treeFiles));
    const uploaded: { [key: string]: FileMetadata } = {};
    for (const filePath of uploads) {
      if (this.isLocalOnly(filePath, remotePaths)) {
        delete treeFiles[filePath];
        continue;
      }
      // If the file was conflicting we upload the resolution, the local file
      // is updated only after the commit.
      const resolution = conflictResolutions.find(
        (c: ConflictResolution) => c.filePath === filePath,
      );
      if (!resolution && (await this.isOversized(filePath))) {
        // Like in syncImpl, for the first sync
        continue;
      }
      if (
        !resolution &&
        !(await this.vault.adapter.exists(normalizePath(filePath)))
      ) {
        // Removed since we planned the upload, the next sync sees the deletion
        continue;
      }
      // We upload bytes, never text: reading a binary file as text fails on
      // iOS, and the SHA we record must be the SHA of exactly what we upload.
      const content = resolution
        ? textToArrayBuffer(resolution.content)
        : await this.vault.adapter.readBinary(normalizePath(filePath));
      const { sha } = await this.client.createBlob({
        content: arrayBufferToBase64(content),
        retry: true,
        maxRetries: 3,
      });
      await this.logger.info("Created blob", filePath);
      treeFiles[filePath] = { path: filePath, mode: "100644", type: "blob", sha };
      const current: FileMetadata | undefined =
        this.metadataStore.data.files[filePath];
      uploaded[filePath] = {
        path: filePath,
        sha,
        dirty: current?.dirty ?? false,
        justDownloaded: false,
        // A resolution is stamped with the sync time: that marks it in the
        // remote metadata and keeps the next syncs from seeing it as edited.
        lastModified: resolution
          ? syncTime
          : (current?.lastModified ?? syncTime),
      };
    }

    // Media kept on this device stay out of the remote metadata too.
    const committedPaths = new Set(
      Object.keys(treeFiles).filter((p) => treeFiles[p].sha !== null),
    );
    const files: { [key: string]: FileMetadata } = {};
    const allFiles = { ...this.metadataStore.data.files, ...uploaded };
    for (const [filePath, metadata] of Object.entries(allFiles)) {
      if (!this.isLocalOnly(filePath, committedPaths)) {
        files[filePath] = metadata;
      }
    }
    const manifestPath = `${this.vault.configDir}/${MANIFEST_FILE_NAME}`;
    treeFiles[manifestPath] ??= { path: manifestPath, mode: "100644", type: "blob" };
    delete treeFiles[manifestPath].sha;
    treeFiles[manifestPath].content = JSON.stringify({
      ...this.metadataStore.data,
      lastSync: syncTime,
      files,
    });

    // Create the new tree
    const newTree: { tree: NewTreeRequestItem[]; base_tree: string } = {
      tree: Object.keys(treeFiles).map(
        (filePath: string) => treeFiles[filePath],
      ),
      base_tree: baseTreeSha,
    };
    const newTreeSha = await this.client.createTree({
      tree: newTree,
      retry: true,
    });

    const commitSha = await this.client.createCommit({
      // TODO: Make this configurable or find a nicer commit message
      message: "Sync",
      treeSha: newTreeSha,
      parent: parentSha,
    });

    try {
      await this.client.updateBranchHead({ sha: commitSha });
    } catch (err) {
      if (err.status === 422) {
        // Not a fast forward: someone committed since we read the branch.
        await this.logger.warn("Branch moved during sync, starting over", {
          parentSha,
        });
        return false;
      }
      throw err;
    }

    this.metadataStore.data.lastSync = syncTime;
    Object.assign(this.metadataStore.data.files, uploaded);
    // Update the local content of all files that had conflicts we resolved
    for (const resolution of conflictResolutions) {
      await this.writeResolution(resolution);
      // The write above counts as an edit; keep the sync timestamp so the
      // resolved file isn't seen as changed again.
      this.metadataStore.data.files[resolution.filePath].lastModified =
        syncTime;
    }
    // Now that the sync is done and we updated the content for conflicting files
    // we can save the latest metadata to disk.
    await this.metadataStore.save();
    await this.logger.info("Sync done");
    return true;
  }

  async downloadFile(file: GetTreeResponseItem, lastModified: number) {
    const normalizedPath = normalizePath(file.path);
    const fileMetadata = this.metadataStore.data.files[file.path];
    if (
      fileMetadata &&
      fileMetadata.sha === file.sha &&
      !fileMetadata.deleted &&
      (await this.vault.adapter.exists(normalizedPath))
    ) {
      // File already exists and has the same SHA, no need to download it again.
      return;
    }
    const blob = await this.client.getBlob({ sha: file.sha, retry: true });
    const fileFolder = normalizePath(
      normalizedPath.split("/").slice(0, -1).join("/"),
    );
    if (!(await this.vault.adapter.exists(fileFolder))) {
      await this.vault.adapter.mkdir(fileFolder);
    }
    // Recorded before writing: the write triggers a vault event and the
    // events listener must find justDownloaded whenever that event fires.
    this.metadataStore.data.files[file.path] = {
      path: file.path,
      sha: file.sha,
      dirty: false,
      justDownloaded: true,
      lastModified: lastModified,
    };
    try {
      await this.vault.adapter.writeBinary(
        normalizedPath,
        base64ToArrayBuffer(blob.content),
      );
    } catch (err) {
      if (fileMetadata) {
        this.metadataStore.data.files[file.path] = fileMetadata;
      } else {
        delete this.metadataStore.data.files[file.path];
      }
      throw err;
    }
    await this.metadataStore.save();
  }

  /**
   * Removes the folders that synced files left empty when they were deleted
   * or moved, on this device or on another. Git keeps no folders, so one
   * emptied elsewhere would otherwise stay on this device for good.
   *
   * Only a folder that held synced files, holds none now and has nothing at
   * all left on disk is removed, deepest first. Folders the user made and
   * never synced a file into, hidden folders and the config dir stay. It never
   * throws.
   */
  private async removeEmptyFolders() {
    const parent = (p: string) => {
      const slash = p.lastIndexOf("/");
      return slash === -1 ? "" : p.slice(0, slash);
    };
    const live = new Set<string>();
    const emptied = new Set<string>();
    for (const [filePath, entry] of Object.entries(
      this.metadataStore.data.files,
    )) {
      const folders = entry.deleted ? emptied : live;
      for (let f = parent(filePath); f !== ""; f = parent(f)) {
        folders.add(f);
      }
    }
    const candidates = [...emptied]
      .filter(
        (f) => !live.has(f) && !f.split("/").some((s) => s.startsWith(".")),
      )
      .sort((a, b) => b.split("/").length - a.split("/").length);
    for (const folder of candidates) {
      try {
        const normalized = normalizePath(folder);
        if (!(await this.vault.adapter.exists(normalized))) {
          continue;
        }
        const { files, folders } = await this.vault.adapter.list(normalized);
        if (files.length > 0 || folders.length > 0) {
          continue;
        }
        // Not recursive: whatever lands in it meanwhile keeps it
        await this.vault.adapter.rmdir(normalized, false);
        await this.logger.info("Removed empty folder", folder);
      } catch (err) {
        await this.logger.warn("Couldn't remove empty folder", {
          folder,
          error: `${err}`,
        });
      }
    }
  }

  async deleteLocalFile(filePath: string) {
    const normalizedPath = normalizePath(filePath);
    if (await this.vault.adapter.exists(normalizedPath)) {
      await this.vault.adapter.remove(normalizedPath);
    }
    const now = Date.now();
    const metadata = this.metadataStore.data.files[filePath];
    if (metadata) {
      metadata.deleted = true;
      metadata.deletedAt = now;
    } else {
      this.metadataStore.data.files[filePath] = {
        path: filePath,
        sha: null,
        dirty: false,
        justDownloaded: false,
        lastModified: now,
        deleted: true,
        deletedAt: now,
      };
    }
    await this.metadataStore.save();
  }

  async loadMetadata() {
    await this.logger.info("Loading metadata");
    await this.metadataStore.load();
    await this.mediaSync.load();
    if (Object.keys(this.metadataStore.data.files).length === 0) {
      await this.logger.info("Metadata was empty, loading all files");
      let files = [];
      let folders = [this.vault.getRoot().path];
      while (folders.length > 0) {
        const folder = folders.pop();
        if (folder === undefined) {
          continue;
        }
        if (!this.settings.syncConfigDir && folder === this.vault.configDir) {
          await this.logger.info("Skipping config dir");
          // Skip the config dir if the user doesn't want to sync it
          continue;
        }
        const res = await this.vault.adapter.list(folder);
        files.push(...res.files);
        folders.push(...res.folders);
      }
      files.forEach((filePath: string) => {
        if (
          filePath === `${this.vault.configDir}/workspace.json` ||
          this.isInternal(filePath)
        ) {
          // Obsidian recommends not syncing the workspace file, and the media
          // files sync on their own
          return;
        }

        this.metadataStore.data.files[filePath] = {
          path: filePath,
          sha: null,
          dirty: false,
          justDownloaded: false,
          lastModified: Date.now(),
        };
      });

      // Must be the first time we run, initialize the metadata store
      // with itself and all files in the vault.
      this.metadataStore.data.files[
        `${this.vault.configDir}/${MANIFEST_FILE_NAME}`
      ] = {
        path: `${this.vault.configDir}/${MANIFEST_FILE_NAME}`,
        sha: null,
        dirty: false,
        justDownloaded: false,
        lastModified: Date.now(),
      };
      this.metadataStore.save();
    }
    await this.logger.info("Loaded metadata");
  }

  /**
   * Add all the files in the config dir in the metadata store.
   * This is mainly useful when the user changes the sync config settings
   * as we need to add those files to the metadata store or they would never be synced.
   */
  async addConfigDirToMetadata() {
    await this.logger.info("Adding config dir to metadata");
    // Get all the files in the config dir
    let files = [];
    let folders = [this.vault.configDir];
    while (folders.length > 0) {
      const folder = folders.pop();
      if (folder === undefined) {
        continue;
      }
      const res = await this.vault.adapter.list(folder);
      files.push(...res.files);
      folders.push(...res.folders);
    }
    // Add them to the metadata store
    files.forEach((filePath: string) => {
      if (this.isInternal(filePath)) {
        // Synced on their own
        return;
      }
      this.metadataStore.data.files[filePath] = {
        path: filePath,
        sha: null,
        dirty: false,
        justDownloaded: false,
        lastModified: Date.now(),
      };
    });
    this.metadataStore.save();
  }

  /**
   * Remove all the files in the config dir from the metadata store.
   * The metadata file is not removed as it must always be present.
   * This is mainly useful when the user changes the sync config settings
   * as we need to remove those files to the metadata store or they would
   * keep being synced.
   */
  async removeConfigDirFromMetadata() {
    await this.logger.info("Removing config dir from metadata");
    // Get all the files in the config dir
    let files = [];
    let folders = [this.vault.configDir];
    while (folders.length > 0) {
      const folder = folders.pop();
      if (folder === undefined) {
        continue;
      }
      const res = await this.vault.adapter.list(folder);
      files.push(...res.files);
      folders.push(...res.folders);
    }

    // Remove all them from the metadata store
    files.forEach((filePath: string) => {
      if (filePath === `${this.vault.configDir}/${MANIFEST_FILE_NAME}`) {
        // We don't want to remove the metadata file even if it's in the config dir
        return;
      }
      delete this.metadataStore.data.files[filePath];
    });
    this.metadataStore.save();
  }

  getFileMetadata(filePath: string): FileMetadata {
    return this.metadataStore.data.files[filePath];
  }

  startEventsListener(plugin: GitHubSyncPlugin) {
    this.eventsListener.start(plugin);
  }

  /**
   * Starts a new sync interval.
   * Raises an error if the interval is already running.
   */
  startSyncInterval(minutes: number): number {
    if (this.syncIntervalId) {
      throw new Error("Sync interval is already running");
    }
    this.syncIntervalId = window.setInterval(
      async () => await this.sync(),
      // Sync interval is set in minutes but setInterval expects milliseconds
      minutes * 60 * 1000,
    );
    return this.syncIntervalId;
  }

  /**
   * Stops the currently running sync interval
   */
  stopSyncInterval() {
    if (this.syncIntervalId) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
  }

  /**
   * Util function that stops and restart the sync interval
   */
  restartSyncInterval(minutes: number) {
    this.stopSyncInterval();
    return this.startSyncInterval(minutes);
  }

  async resetMetadata() {
    this.metadataStore.reset();
    await this.metadataStore.save();
    await this.mediaSync.reset();
  }
}
