import type { ProviderState, Workspace } from "@acp/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusDot } from "@/components/shell/StatusDot";
import { accountState, limitText } from "@/lib/copy";
import { toastFor } from "@/lib/view";

export function SettingsDialog({ open, onOpenChange, workspace, error, syncing, onSync, providers, checking, onCheckHealth, onResetCooldown, connected, serviceOutdated, notes, usage }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspace: Workspace | undefined;
  error: string | null;
  syncing: boolean;
  onSync: (allowBootstrapCommands?: boolean) => void;
  providers: ProviderState[];
  checking: boolean;
  onCheckHealth: () => void;
  onResetCooldown: (id: string) => void;
  connected: boolean;
  serviceOutdated: boolean;
  notes: React.ReactNode;
  usage: React.ReactNode;
}) {
  const failure = error ? toastFor(error) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>AI accounts, this project and the background service.</DialogDescription>
        </DialogHeader>
        {failure && (
          <div role="alert" className="rounded-md border border-destructive/40 p-2 text-xs">
            <p className="font-medium">{failure.title}</p>
            <p className="whitespace-pre-line [overflow-wrap:anywhere]">{failure.description}</p>
            {failure.details && <details><summary className="cursor-pointer">Details</summary><p className="break-all font-mono">{failure.details}</p></details>}
          </div>
        )}
        <Tabs defaultValue="accounts" className="min-w-0 gap-3">
          <TabsList className="h-auto w-full flex-wrap">
            <TabsTrigger value="accounts">AI accounts</TabsTrigger>
            <TabsTrigger value="project">Project</TabsTrigger>
            <TabsTrigger value="notes">Notes</TabsTrigger>
            <TabsTrigger value="usage">Usage &amp; routing</TabsTrigger>
            <TabsTrigger value="service">Service</TabsTrigger>
          </TabsList>
          <TabsContent value="accounts" className="flex flex-col gap-3">
            <ul className="flex flex-col divide-y">
              {providers.map((provider) => {
                const state = accountState(provider, Date.now());
                return (
                  <li key={provider.membershipId} className="flex flex-col gap-1 py-2">
                    <div className="flex items-center gap-2">
                      <StatusDot tone={state.tone} label={state.label} />
                      <span className="truncate font-medium" title={provider.label}>{provider.label}</span>
                      <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{state.label}</span>
                    </div>
                    <p className="text-xs tabular-nums text-muted-foreground">{limitText(provider, Date.now()) ?? `${provider.windowCount} of ${provider.windowLimit} runs used in the current window`}</p>
                    {provider.lastError && <p className="break-words text-xs text-failed">{provider.lastError}</p>}
                    {provider.healthStatus === "cooldown" && (
                      <Button size="xs" variant="outline" className="self-start" onClick={() => onResetCooldown(provider.membershipId)}>Reset limit</Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <Button variant="outline" className="self-start" disabled={checking} onClick={onCheckHealth}>{checking ? "Checking..." : "Check again"}</Button>
          </TabsContent>
          <TabsContent value="project" className="flex flex-col gap-3">
            {workspace ? (<>
              <h3 className="font-medium">{workspace.name}</h3>
              <Button variant="outline" className="self-start" disabled={syncing} onClick={() => onSync()}>Reload project settings</Button>
              <label className="flex items-start gap-3">
                <Switch checked={workspace.allowBootstrapCommands} disabled={syncing} onCheckedChange={(value) => onSync(value)} />
                <span className="flex flex-col">
                  <span>Allow project setup commands</span>
                  <span className="text-xs text-muted-foreground">These run commands written in this repository's .acp.yaml on your computer. Agents may also run its test commands without asking.</span>
                </span>
              </label>
            </>) : <p className="text-muted-foreground">Add a project to change its settings.</p>}
          </TabsContent>
          {/* Stays mounted, so a note being written survives a look at another tab. */}
          <TabsContent value="notes" forceMount className="flex max-h-96 min-h-0 flex-col data-[state=inactive]:hidden">{notes}</TabsContent>
          <TabsContent value="usage" className="flex flex-col gap-3">{usage}</TabsContent>
          <TabsContent value="service" className="flex flex-col gap-3">
            <p>{!connected ? "Not connected." : serviceOutdated ? "Running, from another version of the app." : "Running."}</p>
            <p className="text-xs text-muted-foreground">It keeps running after you close the window, so tasks can finish. Stop it before you update or uninstall the app.</p>
            <Button variant="destructive" className="self-start" onClick={() => void window.acpBridge.stopServiceAndQuit()}>
              Stop background service and quit
            </Button>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
