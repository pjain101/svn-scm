import * as path from "path";
import {
  commands,
  Disposable,
  Event,
  EventEmitter,
  TextEditor,
  ThemeIcon,
  TreeDataProvider,
  TreeItem,
  TreeItemCollapsibleState,
  TreeView,
  Uri,
  window
} from "vscode";
import { ISvnLogEntry } from "../common/types";
import { SourceControlManager } from "../source_control_manager";
import { dispose, setVscodeContext, unwrap } from "../util";
import {
  copyCommitToClipboard,
  fetchMore,
  getCommitIcon,
  getCommitLabel,
  getCommitToolTip,
  getLimit,
  ICachedLog,
  ILogTreeItem,
  insertBaseMarker,
  LogTreeItemKind,
  openDiff,
  openFileRemote,
  transform,
  getCommitDescription
} from "./common";

export class ItemLogProvider
  implements TreeDataProvider<ILogTreeItem>, Disposable {
  private _onDidChangeTreeData: EventEmitter<
    ILogTreeItem | undefined
  > = new EventEmitter<ILogTreeItem | undefined>();
  public readonly onDidChangeTreeData: Event<ILogTreeItem | undefined> = this
    ._onDidChangeTreeData.event;

  private currentItem?: ICachedLog;
  private selectedForCompare?: ILogTreeItem;
  private treeView: TreeView<ILogTreeItem>;
  private _dispose: Disposable[] = [];

  constructor(private sourceControlManager: SourceControlManager) {
    this.treeView = window.createTreeView("itemlog", {
      treeDataProvider: this,
      canSelectMany: true
    });
    this._dispose.push(
      this.treeView,
      window.onDidChangeActiveTextEditor(this.editorChanged, this),
      commands.registerCommand(
        "svn.itemlog.copymsg",
        async (item: ILogTreeItem) => copyCommitToClipboard("msg", item)
      ),
      commands.registerCommand(
        "svn.itemlog.copyrevision",
        async (item: ILogTreeItem) => copyCommitToClipboard("revision", item)
      ),
      commands.registerCommand(
        "svn.itemlog.openFileRemote",
        this.openFileRemoteCmd,
        this
      ),
      commands.registerCommand("svn.itemlog.openDiff", this.openDiffCmd, this),
      commands.registerCommand(
        "svn.itemlog.openDiffBase",
        this.openDiffBaseCmd,
        this
      ),
      commands.registerCommand(
        "svn.itemlog.openDiffHead",
        this.openDiffHeadCmd,
        this
      ),
      commands.registerCommand(
        "svn.itemlog.selectForCompare",
        this.selectForCompareCmd,
        this
      ),
      commands.registerCommand(
        "svn.itemlog.compareWithSelected",
        this.compareWithSelectedCmd,
        this
      ),
      commands.registerCommand(
        "svn.itemlog.compareSelected",
        this.compareSelectedCmd,
        this
      ),
      commands.registerCommand("svn.itemlog.refresh", this.refresh, this)
    );
    this.refresh();
  }

  public dispose() {
    dispose(this._dispose);
  }

  public async openFileRemoteCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = unwrap(this.currentItem);
    return openFileRemote(item.repo, item.svnTarget, commit.revision);
  }

  public async openDiffBaseCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = unwrap(this.currentItem);
    return openDiff(item.repo, item.svnTarget, commit.revision, "BASE");
  }

  public async openDiffHeadCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = unwrap(this.currentItem);
    return openDiff(item.repo, item.svnTarget, commit.revision, "HEAD");
  }

  public async openDiffCmd(element: ILogTreeItem) {
    const commit = element.data as ISvnLogEntry;
    const item = unwrap(this.currentItem);
    const pos = item.entries.findIndex(e => e === commit);
    if (pos === item.entries.length - 1) {
      window.showWarningMessage("Cannot diff last commit");
      return;
    }
    const prevRev = item.entries[pos + 1].revision;
    return openDiff(item.repo, item.svnTarget, prevRev, commit.revision);
  }

  public async selectForCompareCmd(element: ILogTreeItem) {
    if (element.kind !== LogTreeItemKind.Commit) {
      return;
    }
    this.selectedForCompare = element;
    setVscodeContext("svnItemLogSelectedForCompare", true);
  }

  public async compareWithSelectedCmd(element: ILogTreeItem) {
    if (!this.selectedForCompare) {
      window.showWarningMessage("Select a revision for compare first");
      return;
    }
    if (
      element.kind !== LogTreeItemKind.Commit ||
      this.selectedForCompare.kind !== LogTreeItemKind.Commit
    ) {
      return;
    }
    return this.openDiffBetweenCommits(
      this.selectedForCompare.data as ISvnLogEntry,
      element.data as ISvnLogEntry
    );
  }

  public async compareSelectedCmd(
    _element?: ILogTreeItem,
    selection?: ILogTreeItem[]
  ) {
    const selected = (selection || this.treeView.selection || []).filter(
      item => item.kind === LogTreeItemKind.Commit
    );
    if (selected.length !== 2) {
      window.showWarningMessage("Select exactly two revisions to compare");
      return;
    }
    return this.openDiffBetweenCommits(
      selected[0].data as ISvnLogEntry,
      selected[1].data as ISvnLogEntry
    );
  }

  private async openDiffBetweenCommits(a: ISvnLogEntry, b: ISvnLogEntry) {
    if (a.revision === b.revision) {
      window.showWarningMessage("Select two different revisions to compare");
      return;
    }
    const item = unwrap(this.currentItem);
    const revA = parseInt(a.revision, 10);
    const revB = parseInt(b.revision, 10);
    const [older, newer] =
      !isNaN(revA) && !isNaN(revB) && revA > revB ? [b, a] : [a, b];
    return openDiff(
      item.repo,
      item.svnTarget,
      older.revision,
      newer.revision
    );
  }

  public async editorChanged(te?: TextEditor) {
    return this.refresh(undefined, te);
  }

  public async refresh(
    element?: ILogTreeItem,
    te?: TextEditor,
    loadMore?: boolean
  ) {
    // TODO maybe make autorefresh optionable?
    if (loadMore) {
      await fetchMore(unwrap(this.currentItem));
      this._onDidChangeTreeData.fire(element);
      return;
    }

    if (te === undefined) {
      te = window.activeTextEditor;
    }
    if (te) {
      const uri = te.document.uri;
      if (uri.scheme === "file") {
        const repo = this.sourceControlManager.getRepository(uri);
        if (repo !== null) {
          try {
            const info = await repo.getInfo(uri.fsPath);
            const nextTarget = Uri.parse(info.url);
            if (
              !this.currentItem ||
              this.currentItem.svnTarget.toString() !== nextTarget.toString()
            ) {
              this.clearSelectedForCompare();
            }
            this.currentItem = {
              isComplete: false,
              entries: [],
              repo,
              svnTarget: nextTarget,
              persisted: {
                commitFrom: "HEAD",
                baseRevision: parseInt(info.revision, 10)
              },
              order: 0
            };
          } catch (e) {
            // doesn't belong to this repo
          }
        }
      }
      this._onDidChangeTreeData.fire(element);
    }
  }

  private clearSelectedForCompare() {
    this.selectedForCompare = undefined;
    setVscodeContext("svnItemLogSelectedForCompare", false);
  }

  public async getTreeItem(element: ILogTreeItem): Promise<TreeItem> {
    let ti: TreeItem;
    if (element.kind === LogTreeItemKind.Commit) {
      const commit = element.data as ISvnLogEntry;
      ti = new TreeItem(getCommitLabel(commit), TreeItemCollapsibleState.None);
      ti.description = getCommitDescription(commit);
      ti.iconPath = getCommitIcon(commit.author);
      ti.tooltip = getCommitToolTip(commit);
      ti.contextValue = "diffable";
      ti.command = {
        command: "svn.itemlog.openDiff",
        title: "Open diff",
        arguments: [element]
      };
    } else if (element.kind === LogTreeItemKind.TItem) {
      ti = element.data as TreeItem;
    } else {
      throw new Error("Shouldn't happen");
    }
    return ti;
  }

  public async getChildren(
    element: ILogTreeItem | undefined
  ): Promise<ILogTreeItem[]> {
    if (this.currentItem === undefined) {
      return [];
    }
    if (element === undefined) {
      const fname = path.basename(this.currentItem.svnTarget.fsPath);
      const ti = new TreeItem(fname, TreeItemCollapsibleState.Expanded);
      ti.tooltip = path.dirname(this.currentItem.svnTarget.fsPath);
      ti.description = path.dirname(this.currentItem.svnTarget.fsPath);
      ti.iconPath = new ThemeIcon("history");
      const item = {
        kind: LogTreeItemKind.TItem,
        data: ti
      };
      return [item];
    } else {
      const entries = this.currentItem.entries;
      if (entries.length === 0) {
        await fetchMore(this.currentItem);
      }
      const result = transform(entries, LogTreeItemKind.Commit);
      insertBaseMarker(this.currentItem, entries, result);
      if (!this.currentItem.isComplete) {
        const ti = new TreeItem(`Load another ${getLimit()} revisions`);
        const ltItem: ILogTreeItem = {
          kind: LogTreeItemKind.TItem,
          data: ti
        };
        ti.tooltip = "Paging size may be adjusted using log.length setting";
        ti.command = {
          command: "svn.itemlog.refresh",
          arguments: [element, undefined, true],
          title: "refresh element"
        };
        ti.iconPath = new ThemeIcon("unfold");
        result.push(ltItem);
      }
      return result;
    }
  }
}
