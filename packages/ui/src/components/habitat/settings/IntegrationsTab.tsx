import React, { useState, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { GitHubIntegrationPanel } from './GitHubIntegrationPanel.js';
import { ProviderIntegrationPanel } from './ProviderIntegrationPanel.js';
import { useIntegrations } from '../../../lib/useHabitatData.js';
import { queryKeys } from '../../../lib/queryKeys.js';
import { useSessionLiveness } from '../../../lib/sessionState.js';
import { api } from '../../../api/index.js';
import { notify } from '../../../lib/toast.js';
import { Button } from '../../ui/Button.js';
import { Loader2, ExternalLink } from 'lucide-react';
import type { IntegrationSyncResult } from '../../../types/index.js';

interface IntegrationsTabProps {
  habitatId: string;
}

type SyncFeedback = {
  level: 'success' | 'warning' | 'error';
  message: string;
  description?: string;
};

/** Maps the served manual-sync receipt to immediate feedback, keeping the server's own error text when present. */
function describeSyncOutcome(result: IntegrationSyncResult): SyncFeedback {
  const counts = `${result.createdCount} created, ${result.updatedCount} updated, ${result.skippedCount} skipped, ${result.failedCount} failed`;
  const serverError = result.error?.trim();
  if (result.status === 'failed') {
    return {
      level: 'error',
      message: `Sync failed: ${counts}`,
      description: serverError || 'Check the connection settings and try again.',
    };
  }
  if (result.status === 'partial') {
    return {
      level: 'warning',
      message: `Sync partially completed: ${counts}`,
      ...(serverError ? { description: serverError } : {}),
    };
  }
  return { level: 'success', message: `Synced: ${counts}` };
}

export function IntegrationsTab({ habitatId }: IntegrationsTabProps) {
  const isSessionActive = useSessionLiveness();
  const { data, isLoading } = useIntegrations(habitatId);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [showPatForm, setShowPatForm] = useState(false);
  const [patName, setPatName] = useState('');
  const [patToken, setPatToken] = useState('');
  const [patOwner, setPatOwner] = useState('');
  const [patRepo, setPatRepo] = useState('');
  const [patAutoImport, setPatAutoImport] = useState(false);
  const [creating, setCreating] = useState(false);

  const [oauthStep, setOauthStep] = useState<'idle' | 'showing-code' | 'polling'>('idle');
  const [oauthUserCode, setOauthUserCode] = useState('');
  const [oauthVerificationUri, setOauthVerificationUri] = useState('');
  const [_oauthDeviceCode, setOauthDeviceCode] = useState('');
  const [_oauthPollInterval, setOauthPollInterval] = useState(5);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [showJiraForm, setShowJiraForm] = useState(false);
  const [jiraForm, setJiraForm] = useState({ name: '', email: '', token: '', siteUrl: '', projectKey: '', autoImport: false, pullEnabled: true });
  const [showLinearForm, setShowLinearForm] = useState(false);
  const [linearForm, setLinearForm] = useState({ name: '', token: '', teamId: '', autoImport: false, pullEnabled: true });
  const [providerCreating, setProviderCreating] = useState(false);

  const qc = useQueryClient();

  const connections = data?.integrations ?? [];
  const githubConnections = connections.filter((c) => c.provider === 'github');
  const jiraConnections = connections.filter((c) => c.provider === 'jira');
  const linearConnections = connections.filter((c) => c.provider === 'linear');

  function invalidate() {
    qc.invalidateQueries({ queryKey: queryKeys.integrations.list(habitatId) });
  }

  async function handleSync(connectionId: string) {
    setSyncingId(connectionId);
    try {
      const result = await api.integrations.sync(connectionId);
      if (!isSessionActive()) return;
      const feedback = describeSyncOutcome(result);
      const options = feedback.description ? { description: feedback.description } : undefined;
      if (feedback.level === 'warning') notify.warning(feedback.message, options);
      else if (feedback.level === 'error') notify.error(feedback.message, options);
      else notify.success(feedback.message, options);
      invalidate();
    } catch (err) {
      if (!isSessionActive()) return;
      notify.error((err as Error).message);
    } finally {
      setSyncingId(null);
    }
  }

  async function handleToggleEnabled(connectionId: string, enabled: boolean) {
    try {
      await api.integrations.update(connectionId, { enabled });
      invalidate();
    } catch (err) {
      if (!isSessionActive()) return;
      notify.error((err as Error).message);
    }
  }

  async function handleToggleAutoImport(connectionId: string, autoImport: boolean) {
    try {
      await api.integrations.update(connectionId, { autoImport });
      invalidate();
    } catch (err) {
      if (!isSessionActive()) return;
      notify.error((err as Error).message);
    }
  }

  async function handleDisconnect(connectionId: string) {
    try {
      await api.integrations.disable(connectionId);
      if (!isSessionActive()) return;
      notify.success('Connection disconnected');
      invalidate();
    } catch (err) {
      if (!isSessionActive()) return;
      notify.error((err as Error).message);
    }
  }

  async function handleCreatePat(e: React.FormEvent) {
    e.preventDefault();
    setCreating(true);
    try {
      await api.integrations.createGitHubPat(habitatId, {
        name: patName,
        token: patToken,
        repositoryOwner: patOwner,
        repositoryName: patRepo,
        autoImport: patAutoImport,
      });
      if (!isSessionActive()) return;
      notify.success('GitHub connection created');
      setShowPatForm(false);
      setPatName('');
      setPatToken('');
      setPatOwner('');
      setPatRepo('');
      setPatAutoImport(false);
      invalidate();
    } catch (err) {
      if (!isSessionActive()) return;
      notify.error((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  async function handleStartOAuth() {
    setOauthError(null);
    setOauthStep('showing-code');
    try {
      const flow = await api.integrations.startGitHubDeviceFlow(habitatId);
      if (!isSessionActive()) return;
      setOauthUserCode(flow.userCode);
      setOauthVerificationUri(flow.verificationUri);
      setOauthDeviceCode(flow.deviceCode);
      setOauthPollInterval(flow.interval);

      startPolling(flow.deviceCode, flow.interval);
    } catch (err) {
      setOauthError((err as Error).message);
      setOauthStep('idle');
    }
  }

  function startPolling(deviceCode: string, interval: number) {
    setOauthStep('polling');
    const poll = async () => {
      if (!isSessionActive()) return;
      try {
        const result = await api.integrations.pollGitHubDeviceFlow(habitatId, { deviceCode });
        if (!isSessionActive()) return;
        if (result.status === 'pending') {
          pollTimerRef.current = setTimeout(poll, interval * 1000);
          return;
        }
        if (result.integration) {
          notify.success('GitHub connected successfully');
          resetOAuth();
          invalidate();
          return;
        }
      } catch (err) {
        setOauthError((err as Error).message);
        resetOAuth();
      }
    };
    pollTimerRef.current = setTimeout(poll, interval * 1000);
  }

  function resetOAuth() {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setOauthStep('idle');
    setOauthUserCode('');
    setOauthVerificationUri('');
    setOauthDeviceCode('');
    setOauthError(null);
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-sm font-medium mb-2">GitHub</h3>
        {isLoading ? (
          <div className="py-4 text-center text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin inline mr-1" />
            Loading...
          </div>
        ) : githubConnections.length === 0 && !showPatForm && oauthStep === 'idle' ? (
          <div className="space-y-3">
            <div className="py-4 text-center text-sm text-muted-foreground">
              No GitHub connections. Connect a repository to import issues as missions.
            </div>
            <div className="flex flex-col items-center gap-2">
              <Button size="sm" onClick={handleStartOAuth}>
                Connect with GitHub
              </Button>
              <button
                type="button"
                className="text-xs text-muted-foreground hover:underline"
                onClick={() => setShowPatForm(true)}
              >
                Use a personal access token instead
              </button>
            </div>
          </div>
        ) : (
          null
        )}

        {oauthStep !== 'idle' && (
          <div className="border rounded-lg p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span className="text-sm font-medium">Authorizing with GitHub</span>
            </div>
            <div className="bg-accent rounded-md p-3 text-center space-y-2">
              <p className="text-xs text-muted-foreground">Enter this code at the verification URL:</p>
              <p className="text-2xl font-mono tracking-widest">{oauthUserCode}</p>
              <a
                href={oauthVerificationUri}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              >
                {oauthVerificationUri}
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <p className="text-xs text-muted-foreground text-center">
              {oauthStep === 'polling'
                ? 'Waiting for authorization...'
                : 'Copy the code and open the URL above in your browser.'}
            </p>
            {oauthError && (
              <p className="text-xs text-red-600 text-center">{oauthError}</p>
            )}
            <div className="flex justify-center">
              <Button size="sm" variant="ghost" onClick={resetOAuth}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {githubConnections.length > 0 && !showPatForm && oauthStep === 'idle' && (
          <div className="space-y-3">
            {githubConnections.map((conn) => (
              <GitHubIntegrationPanel
                key={conn.id}
                connection={conn}
                syncing={syncingId === conn.id}
                onSync={handleSync}
                onToggleEnabled={handleToggleEnabled}
                onToggleAutoImport={handleToggleAutoImport}
                onDisconnect={handleDisconnect}
              />
            ))}
            {!showPatForm && (
              <div className="flex flex-col items-center gap-2 pt-2 border-t">
                <Button size="sm" variant="outline" onClick={handleStartOAuth}>
                  Connect Another via GitHub
                </Button>
                <button
                  type="button"
                  className="text-xs text-muted-foreground hover:underline"
                  onClick={() => setShowPatForm(true)}
                >
                  Use a personal access token instead
                </button>
              </div>
            )}
          </div>
        )}

        {showPatForm && (
          <form onSubmit={handleCreatePat} className="border rounded-lg p-4 space-y-3 mt-3">
            <h4 className="text-sm font-medium">Connect via Personal Access Token</h4>
            <p className="text-xs text-muted-foreground">
              Advanced option. Provide a GitHub PAT with <code>repo</code> scope.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground">Connection Name</label>
                <input
                  type="text"
                  value={patName}
                  onChange={(e) => setPatName(e.target.value)}
                  className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm"
                  placeholder="My GitHub Repo"
                  required
                />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Personal Access Token</label>
                <input
                  type="password"
                  value={patToken}
                  onChange={(e) => setPatToken(e.target.value)}
                  className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm"
                  placeholder="ghp_..."
                  required
                />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Repository Owner</label>
                <input
                  type="text"
                  value={patOwner}
                  onChange={(e) => setPatOwner(e.target.value)}
                  className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm"
                  placeholder="owner or org"
                  required
                />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Repository Name</label>
                <input
                  type="text"
                  value={patRepo}
                  onChange={(e) => setPatRepo(e.target.value)}
                  className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm"
                  placeholder="my-repo"
                  required
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="pat-auto-import"
                checked={patAutoImport}
                onChange={(e) => setPatAutoImport(e.target.checked)}
                className="rounded"
              />
              <label htmlFor="pat-auto-import" className="text-sm text-muted-foreground">
                Auto-import new issues as missions
              </label>
            </div>
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" loading={creating}>
                Connect
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowPatForm(false)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </div>

      <div>
        <h3 className="text-sm font-medium mb-2">Jira Cloud</h3>
        {jiraConnections.length > 0 ? (
          <div className="space-y-3">
            {jiraConnections.map((conn) => (
              <ProviderIntegrationPanel
                key={conn.id}
                connection={conn}
                syncing={syncingId === conn.id}
                onSync={handleSync}
                onToggleEnabled={handleToggleEnabled}
                onDisconnect={handleDisconnect}
                providerLabel="Jira"
                providerColor="bg-blue-100 text-blue-800"
                detailLine={conn.projectKey ? `Project: ${conn.projectKey}` : undefined}
                externalLink={conn.externalBaseUrl ?? undefined}
                externalLinkLabel={conn.externalTenantName ?? undefined}
              />
            ))}
          </div>
        ) : !showJiraForm ? (
          <div className="space-y-3">
            <div className="py-4 text-center text-sm text-muted-foreground">
              No Jira connections. Sync Jira issues as intake candidates.
            </div>
            <div className="flex flex-col items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setShowJiraForm(true)}>
                Connect Jira via API Token
              </Button>
            </div>
          </div>
        ) : null}
        {showJiraForm && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setProviderCreating(true);
              try {
                await api.integrations.createJiraApiKey(habitatId, jiraForm);
                if (!isSessionActive()) return;
                notify.success('Jira connection created');
                setShowJiraForm(false);
                setJiraForm({ name: '', email: '', token: '', siteUrl: '', projectKey: '', autoImport: false, pullEnabled: true });
                invalidate();
              } catch (err) {
                if (!isSessionActive()) return;
                notify.error((err as Error).message);
              } finally {
                setProviderCreating(false);
              }
            }}
            className="border rounded-lg p-4 space-y-3"
          >
            <h4 className="text-sm font-medium">Connect Jira Cloud</h4>
            <div className="rounded-lg border bg-accent/40 p-3 text-xs text-muted-foreground space-y-2">
              <p>
                Jira Cloud uses your Atlassian email plus an API token. Create one at{' '}
                <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline inline-flex items-center gap-1">
                  Atlassian API tokens <ExternalLink className="h-3 w-3" />
                </a>
                , then paste it here. Orcy stores it locally and never displays it again.
              </p>
              <p>Use your Jira site URL, like <code>https://your-site.atlassian.net</code>, and the project key shown in Jira issue IDs, like <code>ENG</code> from <code>ENG-123</code>.</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground">Connection Name</label>
                <input type="text" value={jiraForm.name} onChange={(e) => setJiraForm({ ...jiraForm, name: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="My Jira Project" required />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Atlassian Email</label>
                <input type="email" value={jiraForm.email} onChange={(e) => setJiraForm({ ...jiraForm, email: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="you@example.com" required />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">API Token</label>
                <input type="password" value={jiraForm.token} onChange={(e) => setJiraForm({ ...jiraForm, token: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="ATATT3xF..." required />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Site URL</label>
                <input type="text" value={jiraForm.siteUrl} onChange={(e) => setJiraForm({ ...jiraForm, siteUrl: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="https://mysite.atlassian.net" required />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Project Key</label>
                <input type="text" value={jiraForm.projectKey} onChange={(e) => setJiraForm({ ...jiraForm, projectKey: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="PROJ" required />
              </div>
            </div>
            <div className="flex items-center gap-6">
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                <input type="checkbox" checked={jiraForm.pullEnabled} onChange={(e) => setJiraForm({ ...jiraForm, pullEnabled: e.target.checked })} className="rounded" />
                Pull Enabled
              </label>
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                <input type="checkbox" checked={jiraForm.autoImport} onChange={(e) => setJiraForm({ ...jiraForm, autoImport: e.target.checked })} className="rounded" />
                Auto Import
              </label>
            </div>
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" loading={providerCreating}>Connect</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowJiraForm(false)}>Cancel</Button>
            </div>
          </form>
        )}
      </div>

      <div>
        <h3 className="text-sm font-medium mb-2">Linear</h3>
        {linearConnections.length > 0 ? (
          <div className="space-y-3">
            {linearConnections.map((conn) => (
              <ProviderIntegrationPanel
                key={conn.id}
                connection={conn}
                syncing={syncingId === conn.id}
                onSync={handleSync}
                onToggleEnabled={handleToggleEnabled}
                onDisconnect={handleDisconnect}
                providerLabel="Linear"
                providerColor="bg-violet-100 text-violet-800"
                detailLine={conn.teamId ? `Team: ${conn.name}` : undefined}
              />
            ))}
          </div>
        ) : !showLinearForm ? (
          <div className="space-y-3">
            <div className="py-4 text-center text-sm text-muted-foreground">
              No Linear connections. Sync Linear issues as intake candidates.
            </div>
            <div className="flex flex-col items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setShowLinearForm(true)}>
                Connect Linear via API Key
              </Button>
              <p className="text-xs text-muted-foreground text-center max-w-xl">
                For OAuth, sign in to this Orcy API with <code>orcy auth login &lt;username&gt;</code>, then run <code>orcy integrations connect &lt;habitat-id&gt; linear --as &lt;username&gt;</code>. For a custom Linear OAuth app, register <code>http://127.0.0.1:17530/callback</code> as the callback URL.
              </p>
            </div>
          </div>
        ) : null}
        {showLinearForm && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setProviderCreating(true);
              try {
                await api.integrations.createLinearApiKey(habitatId, linearForm);
                if (!isSessionActive()) return;
                notify.success('Linear connection created');
                setShowLinearForm(false);
                setLinearForm({ name: '', token: '', teamId: '', autoImport: false, pullEnabled: true });
                invalidate();
              } catch (err) {
                if (!isSessionActive()) return;
                notify.error((err as Error).message);
              } finally {
                setProviderCreating(false);
              }
            }}
            className="border rounded-lg p-4 space-y-3"
          >
            <h4 className="text-sm font-medium">Connect Linear</h4>
            <p className="text-xs text-muted-foreground">
              Provide a Linear personal API key. For OAuth, sign in with <code>orcy auth login &lt;username&gt;</code>, then run <code>orcy integrations connect &lt;habitat-id&gt; linear --as &lt;username&gt;</code>.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground">Connection Name</label>
                <input type="text" value={linearForm.name} onChange={(e) => setLinearForm({ ...linearForm, name: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="My Linear Team" required />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">API Key</label>
                <input type="password" value={linearForm.token} onChange={(e) => setLinearForm({ ...linearForm, token: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="lin_api_..." required />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">Team ID</label>
                <input type="text" value={linearForm.teamId} onChange={(e) => setLinearForm({ ...linearForm, teamId: e.target.value })} className="mt-1 w-full rounded-md border bg-transparent px-3 py-1.5 text-sm" placeholder="team-uuid" required />
              </div>
            </div>
            <div className="flex items-center gap-6">
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                <input type="checkbox" checked={linearForm.pullEnabled} onChange={(e) => setLinearForm({ ...linearForm, pullEnabled: e.target.checked })} className="rounded" />
                Pull Enabled
              </label>
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                <input type="checkbox" checked={linearForm.autoImport} onChange={(e) => setLinearForm({ ...linearForm, autoImport: e.target.checked })} className="rounded" />
                Auto Import
              </label>
            </div>
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" loading={providerCreating}>Connect</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowLinearForm(false)}>Cancel</Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
