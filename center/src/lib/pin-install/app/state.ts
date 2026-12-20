import {
  createDeviceLogLine,
  type AdbConnectionInfo,
  type BrowserSupportResult,
} from "../device";
import type { InstallInspectionResult } from "../domain/inspection";
import type { InstallOperationResult } from "../ops/install";
import type { OperationProgressEvent } from "../ops/phases";
import type { RemoveConflictsOperationResult } from "../ops/removeConflicts";
import type { UninstallOperationResult } from "../ops/uninstall";
import type { ResolvedInstallTarget } from "../releases/assets";
import type { TargetLock } from "../releases/targetLock";
import { DEFAULT_POST_INSTALL_LINK } from "./postInstallLink";

export type InstallControllerStage =
  | "intro"
  | "unsupported-browser"
  | "connecting"
  | "inspecting"
  | "connected-idle"
  | "blocked"
  | "operating"
  | "result"
  | "error";

export const STAGE_LABELS: Record<InstallControllerStage, string> = {
  intro: "Disconnected",
  "unsupported-browser": "Unsupported Browser",
  connecting: "Connecting",
  inspecting: "Inspecting",
  "connected-idle": "Connected",
  blocked: "Blocked",
  operating: "Action In Progress",
  result: "Result",
  error: "Error",
};

export type ControllerTone = "default" | "info" | "success" | "warning" | "danger";

export type ControllerOperationResult =
  | {
      readonly kind: "install";
      readonly result: InstallOperationResult;
    }
  | {
      readonly kind: "uninstall";
      readonly result: UninstallOperationResult;
    }
  | {
      readonly kind: "remove-conflicts";
      readonly result: RemoveConflictsOperationResult;
    };

export interface InstallProgressEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly phase: OperationProgressEvent["phase"] | "Inspect";
  readonly message: string;
  readonly overallPercent: number | null;
  readonly phasePercent: number | null;
  readonly phaseCompleted: number | null;
  readonly phaseTotal: number | null;
  readonly phaseUnitLabel: string | null;
  readonly bytesLoaded: number | null;
  readonly bytesTotal: number | null;
}

export interface InstallControllerState {
  readonly browserSupport: BrowserSupportResult;
  readonly stage: InstallControllerStage;
  readonly inspection: InstallInspectionResult | null;
  readonly target: ResolvedInstallTarget | null;
  readonly targetLock: TargetLock | null;
  readonly connection: AdbConnectionInfo | null;
  readonly isBusy: boolean;
  readonly error: string | null;
  readonly lastOperationResult: ControllerOperationResult | null;
  readonly progressEntries: readonly InstallProgressEntry[];
  readonly currentProgress: InstallProgressEntry | null;
}

export interface InstallActionCommand {
  readonly visible: boolean;
  readonly label: string;
  readonly disabled: boolean;
  readonly reason: string | null;
}

export interface InstallLinkCommand {
  readonly visible: boolean;
  readonly label: string;
  readonly href: string;
}

export interface InstallControllerCommands {
  readonly connect: InstallActionCommand;
  readonly primaryAction: InstallActionCommand;
  readonly installApkFile: InstallActionCommand;
  readonly uninstall: InstallActionCommand;
  readonly removeConflicts: InstallActionCommand;
  readonly removeUnrecognized: InstallActionCommand;
  readonly recheck: InstallActionCommand;
  readonly startOver: InstallActionCommand;
  readonly goToCenter: InstallLinkCommand;
}

interface InspectionStartedAction {
  readonly type: "inspection-started";
  readonly stage: "connecting" | "inspecting";
}

interface ConnectionEstablishedAction {
  readonly type: "connection-established";
  readonly connection: AdbConnectionInfo;
}

interface InspectionCompletedAction {
  readonly type: "inspection-completed";
  readonly connection: AdbConnectionInfo;
  readonly inspection: InstallInspectionResult;
  readonly target: ResolvedInstallTarget | null;
  readonly targetLock: TargetLock | null;
}

interface InspectionFailedAction {
  readonly type: "inspection-failed";
  readonly connection: AdbConnectionInfo | null;
  readonly error: string;
}

interface OperationStartedAction {
  readonly type: "operation-started";
}

interface OperationProgressAction {
  readonly type: "operation-progress";
  readonly event: OperationProgressEvent;
}

interface OperationCompletedAction {
  readonly type: "operation-completed";
  readonly result: ControllerOperationResult;
  readonly inspection: InstallInspectionResult | null;
}

interface OperationFailedAction {
  readonly type: "operation-failed";
  readonly error: string;
}

interface ResetAction {
  readonly type: "reset";
}

export type InstallControllerAction =
  | InspectionStartedAction
  | ConnectionEstablishedAction
  | InspectionCompletedAction
  | InspectionFailedAction
  | OperationStartedAction
  | OperationProgressAction
  | OperationCompletedAction
  | OperationFailedAction
  | ResetAction;

/** Why an install cannot start on a Pin whose storage is still locked. */
export const PIN_LOCKED_COPY = "Your Pin is locked. Unlock it, then choose Check again.";
export const PIN_UNLOCK_UNCONFIRMED_COPY =
  "Center couldn’t confirm that your Pin is unlocked. Unlock it, then choose Check again.";

function createProgressEntry(event: OperationProgressEvent): InstallProgressEntry {
  const line = createDeviceLogLine(event.message);
  return {
    ...line,
    phase: event.phase,
    message: event.message,
    overallPercent: event.overallPercent,
    phasePercent: event.phasePercent,
    phaseCompleted: event.phaseCompleted,
    phaseTotal: event.phaseTotal,
    phaseUnitLabel: event.phaseUnitLabel,
    bytesLoaded: event.bytes?.loaded ?? null,
    bytesTotal: event.bytes?.total ?? null,
  };
}

function hasInstalledManagedPackages(inspection: InstallInspectionResult): boolean {
  return Object.values(inspection.packages).some((pkg) => pkg.installed);
}

function hasRemovableManagedState(inspection: InstallInspectionResult): boolean {
  return inspection.helperPresentUnexpectedly || hasInstalledManagedPackages(inspection);
}

function hasDetectedRemovableConflicts(inspection: InstallInspectionResult): boolean {
  return inspection.detectedConflicts.some(
    (conflict) =>
      conflict.installedPackageIds.length > 0 ||
      (conflict.cleanupFilePaths?.length ?? 0) > 0 ||
      conflict.cleanupCommands.length > 0,
  );
}

export function isControllerOperationSuccessful(
  result: ControllerOperationResult | null,
): boolean {
  return result?.result.success ?? false;
}

export function getStageFromInspection(
  inspection: InstallInspectionResult | null,
): InstallControllerStage {
  if (!inspection) {
    return "intro";
  }

  if (inspection.installActionsBlocked) {
    return "blocked";
  }

  return "connected-idle";
}

export function createInitialInstallControllerState(
  browserSupport: BrowserSupportResult,
): InstallControllerState {
  return {
    browserSupport,
    stage: browserSupport.supported ? "intro" : "unsupported-browser",
    inspection: null,
    target: null,
    targetLock: null,
    connection: null,
    isBusy: false,
    error: null,
    lastOperationResult: null,
    progressEntries: [],
    currentProgress: null,
  };
}

export function installControllerReducer(
  state: InstallControllerState,
  action: InstallControllerAction,
): InstallControllerState {
  switch (action.type) {
    case "inspection-started": {
      return {
        ...state,
        stage: action.stage,
        isBusy: true,
        error: null,
        lastOperationResult: null,
        currentProgress: null,
      };
    }

    case "connection-established": {
      return {
        ...state,
        connection: action.connection,
        stage: "inspecting",
      };
    }

    case "inspection-completed": {
      if (state.stage === "operating") {
        return state;
      }
      return {
        ...state,
        stage: getStageFromInspection(action.inspection),
        inspection: action.inspection,
        target: action.target,
        targetLock: action.targetLock,
        connection: action.connection,
        isBusy: false,
        error: null,
        lastOperationResult: null,
        currentProgress: null,
      };
    }

    case "inspection-failed": {
      if (state.stage === "operating") {
        return state;
      }
      return {
        ...state,
        stage: "error",
        inspection: null,
        target: null,
        targetLock: null,
        connection: action.connection,
        isBusy: false,
        error: action.error,
        lastOperationResult: null,
        currentProgress: null,
      };
    }

    case "operation-started": {
      return {
        ...state,
        stage: "operating",
        isBusy: true,
        error: null,
        lastOperationResult: null,
        progressEntries: [],
        currentProgress: null,
      };
    }

    case "operation-progress": {
      const nextEntry = createProgressEntry(action.event);
      const shouldLogEntry = action.event.logEntry ?? true;
      return {
        ...state,
        progressEntries: shouldLogEntry ? [...state.progressEntries, nextEntry] : state.progressEntries,
        currentProgress: nextEntry,
      };
    }

    case "operation-completed": {
      return {
        ...state,
        stage: "result",
        inspection: action.inspection ?? state.inspection,
        isBusy: false,
        error: null,
        lastOperationResult: action.result,
        currentProgress: null,
      };
    }

    case "operation-failed": {
      return {
        ...state,
        stage: "error",
        isBusy: false,
        error: action.error,
        currentProgress: null,
      };
    }

    case "reset": {
      return createInitialInstallControllerState(state.browserSupport);
    }

    default: {
      return state;
    }
  }
}

export interface DeriveInstallControllerCommandsOptions {
  readonly postInstallLink?: {
    readonly label: string;
    readonly href: string;
  };
}

export function deriveInstallControllerCommands(
  state: InstallControllerState,
  options: DeriveInstallControllerCommandsOptions = {},
): InstallControllerCommands {
  const postInstallLink = options.postInstallLink ?? DEFAULT_POST_INSTALL_LINK;
  const hasConnection = state.connection !== null;
  const hasInspection = state.inspection !== null;
  const resultSuccessful = isControllerOperationSuccessful(state.lastOperationResult);
  const hasRemovableState = state.inspection ? hasRemovableManagedState(state.inspection) : true;
  const hasDetectedConflicts = state.inspection ? hasDetectedRemovableConflicts(state.inspection) : false;
  const unrecognizedPackageCount =
    state.inspection?.unrecognizedPackages?.length ?? 0;
  const installActionsBlockedReason =
    state.inspection?.installActionsBlockedReason ??
    "Center couldn’t load a verified Pin release from your server.";
  const credentialState = state.inspection?.readiness.credentialState.state;
  const deviceCredentialUnavailable =
    hasInspection && credentialState !== "unlocked";
  const credentialUnavailableReason =
    credentialState === "locked"
      ? PIN_LOCKED_COPY
      : PIN_UNLOCK_UNCONFIRMED_COPY;
  const installerAvailable = state.inspection?.packages.installer.installed ?? false;
  const inspectionStaleAfterError = state.stage === "error";
  const staleErrorReason = "Check the Pin again before running another change.";

  return {
    connect: {
      visible: !hasConnection && state.stage !== "result",
      label: "Connect over USB",
      disabled: state.isBusy || !state.browserSupport.supported,
      reason: !state.browserSupport.supported
        ? "Use a secure desktop Chromium browser with WebUSB support."
        : state.isBusy
          ? "Wait for the current task to finish."
          : null,
    },
    primaryAction: {
      visible:
        (hasInspection || state.stage === "inspecting" || state.stage === "connecting") &&
        state.stage !== "operating" &&
        !(state.stage === "result" && resultSuccessful),
      label:
        state.inspection?.actionState.action ??
        (state.stage === "connecting"
          ? "Connecting…"
          : state.stage === "inspecting"
            ? "Checking…"
            : "Install"),
      disabled:
        state.isBusy ||
        !hasInspection ||
        inspectionStaleAfterError ||
        Boolean(state.inspection?.installActionsBlocked) ||
        deviceCredentialUnavailable,
      reason: state.isBusy
        ? "Wait for the current task to finish."
        : !hasInspection
          ? "Connect a device and inspect its state first."
          : inspectionStaleAfterError
            ? staleErrorReason
            : state.inspection.installActionsBlocked
              ? installActionsBlockedReason
              : deviceCredentialUnavailable
                ? credentialUnavailableReason
                : null,
    },
    installApkFile: {
      visible: hasConnection || hasInspection,
      label: "Install an APK file…",
      disabled:
        state.isBusy ||
        !hasConnection ||
        !hasInspection ||
        inspectionStaleAfterError ||
        deviceCredentialUnavailable ||
        !installerAvailable,
      reason: state.isBusy
        ? "Wait for the current task to finish."
        : !hasConnection
          ? "Connect a device before installing an APK file."
          : !hasInspection
            ? "Connect a device and inspect its state first."
            : inspectionStaleAfterError
              ? staleErrorReason
              : deviceCredentialUnavailable
                ? credentialUnavailableReason
                : !installerAvailable
                  ? "APK file install requires the Device Installer to be installed."
                  : null,
    },
    uninstall: {
      visible:
        (hasConnection || hasInspection) &&
        state.stage !== "operating" &&
        !(state.stage === "result" && state.lastOperationResult?.kind === "uninstall" && resultSuccessful),
      label: "Uninstall Luma…",
      disabled: state.isBusy || !hasConnection || inspectionStaleAfterError || !hasRemovableState,
      reason: state.isBusy
        ? "Wait for the current task to finish."
        : !hasConnection
          ? "Connect a device before uninstalling."
          : inspectionStaleAfterError
            ? staleErrorReason
            : !hasRemovableState
              ? "Nothing to remove. This device does not currently have managed packages installed."
              : null,
    },
    removeConflicts: {
      visible:
        (hasConnection || hasInspection) &&
        state.stage !== "operating" &&
        !(state.stage === "result" && state.lastOperationResult?.kind === "remove-conflicts" && resultSuccessful) &&
        hasDetectedConflicts,
      label: "Remove conflicting apps…",
      disabled: state.isBusy || !hasConnection || inspectionStaleAfterError || !hasDetectedConflicts,
      reason: state.isBusy
        ? "Wait for the current task to finish."
        : !hasConnection
          ? "Connect a device before removing conflicts."
          : inspectionStaleAfterError
            ? staleErrorReason
            : !hasDetectedConflicts
              ? "No known conflicting packages were detected."
              : null,
    },
    removeUnrecognized: {
      visible:
        (hasConnection || hasInspection) &&
        state.stage !== "operating" &&
        unrecognizedPackageCount > 0,
      label: "Remove unrecognized apps…",
      disabled: state.isBusy || !hasConnection || inspectionStaleAfterError || unrecognizedPackageCount === 0,
      reason: state.isBusy
        ? "Wait for the current task to finish."
        : !hasConnection
          ? "Connect a device before removing unrecognized apps."
          : inspectionStaleAfterError
            ? staleErrorReason
            : unrecognizedPackageCount === 0
              ? "No unrecognized apps were detected."
              : null,
    },
    recheck: {
      visible:
        state.stage === "blocked" ||
        // A locked Pin cannot be installed to. After unlocking it, the one
        // thing to do is read it again.
        (hasConnection && state.stage === "connected-idle" && deviceCredentialUnavailable) ||
        (hasConnection &&
          (state.stage === "error" ||
            (state.stage === "result" &&
              ((state.lastOperationResult?.kind === "install" &&
                !state.lastOperationResult.result.success) ||
                state.lastOperationResult?.kind === "remove-conflicts")))),
      label: "Check again",
      disabled: state.isBusy,
      reason: state.isBusy ? "Wait for the current task to finish." : null,
    },
    startOver: {
      visible:
        state.stage !== "intro" ||
        hasConnection ||
        state.inspection !== null ||
        state.target !== null ||
        state.lastOperationResult !== null ||
        state.error !== null,
      // Start over releases the USB device, so say that when one is attached.
      label: hasConnection ? "Disconnect" : "Start over",
      disabled: state.isBusy,
      reason: state.isBusy ? "The current action cannot be cancelled." : null,
    },
    goToCenter: {
      visible:
        state.stage === "result" &&
        state.lastOperationResult?.kind === "install" &&
        resultSuccessful,
      label: postInstallLink.label,
      href: postInstallLink.href,
    },
  };
}
