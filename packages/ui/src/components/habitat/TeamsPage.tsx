import React, { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/index.js';
import { Button } from '../ui/Button.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { notify } from '../../lib/toast.js';
import { useOrganizations, useOrganizationTeams, useTeamMembers } from '../../lib/useHabitatData.js';
import { queryKeys } from '../../lib/queryKeys.js';
import { Plus, Users, Trash2, Shield, UserPlus, AlertCircle, Loader2 } from 'lucide-react';
import type { Organization, Team } from '../../types/index.js';

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function getQueryErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return null;
}

interface ReadErrorAlertProps {
  title: string;
  error: unknown;
  retryLabel: string;
  retryingLabel: string;
  isFetching: boolean;
  onRetry: () => void;
}

/** Inline error and retry banner scoped to a single Teams read query. */
function ReadErrorAlert({
  title,
  error,
  retryLabel,
  retryingLabel,
  isFetching,
  onRetry,
}: ReadErrorAlertProps) {
  const detail = getQueryErrorMessage(error);
  return (
    <div
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-foreground"
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <p className="font-medium text-destructive">{title}</p>
            {detail && <p className="mt-0.5 text-muted-foreground">{detail}</p>}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isFetching}
            onClick={onRetry}
          >
            {isFetching ? retryingLabel : retryLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function TeamsPage() {
  const qc = useQueryClient();

  const [selectedOrg, setSelectedOrg] = useState<Organization | null>(null);
  const [selectedTeam, setSelectedTeam] = useState<Team | null>(null);

  const [showCreateOrg, setShowCreateOrg] = useState(false);
  const createOrgGeneration = useRef(0);
  const cancelledCreateOrgGeneration = useRef<number | null>(null);
  const pendingCreateOrg = useRef<number | null>(null);
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [showCreateTeam, setShowCreateTeam] = useState(false);
  const [showAddMember, setShowAddMember] = useState(false);

  const [orgName, setOrgName] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [teamName, setTeamName] = useState('');
  const [teamSlug, setTeamSlug] = useState('');
  const [memberUserId, setMemberUserId] = useState('');
  const [memberRole, setMemberRole] = useState<'owner' | 'admin' | 'member'>('member');

  const [teamPendingDelete, setTeamPendingDelete] = useState<Team | null>(null);
  const [isDeletingTeam, setIsDeletingTeam] = useState(false);

  const orgId = selectedOrg?.id;
  const teamId = selectedTeam?.id;

  const orgsQuery = useOrganizations();
  const teamsQuery = useOrganizationTeams(orgId);
  const membersQuery = useTeamMembers(teamId);

  const organizations = orgsQuery.data ?? [];
  const teams = teamsQuery.data ?? [];
  const members = membersQuery.data ?? [];
  const loading = orgsQuery.isLoading;

  function handleSelectOrg(org: Organization) {
    setSelectedOrg(org);
    setSelectedTeam(null);
    // Selecting an organization is a roster change: close the member form and
    // drop its draft so an old user id/role can never reach the next team.
    setShowAddMember(false);
    setMemberUserId('');
    setMemberRole('member');
  }

  async function handleCreateOrg(e: React.FormEvent) {
    e.preventDefault();
    if (!orgName.trim() || pendingCreateOrg.current !== null) return;
    const generation = ++createOrgGeneration.current;
    pendingCreateOrg.current = generation;
    setCreatingOrg(true);
    try {
      const org = await api.organizations.create({ name: orgName.trim(), slug: orgSlug || slugify(orgName) });
      await qc.invalidateQueries({ queryKey: queryKeys.organizations.list() });
      // Clear the submitted draft if its dialog is still current or was only cancelled.
      // A reopened dialog owns its own draft and must not be changed by this response.
      if (createOrgGeneration.current === generation ||
          (cancelledCreateOrgGeneration.current === generation && createOrgGeneration.current === generation + 1)) {
        setOrgName('');
        setOrgSlug('');
      }
      if (generation === createOrgGeneration.current) {
        handleSelectOrg(org);
        setShowCreateOrg(false);
      }
      notify.success(`Organization "${org.name}" created`);
    } catch (err) {
      notify.error((err as Error).message);
    } finally {
      if (pendingCreateOrg.current === generation) {
        pendingCreateOrg.current = null;
        setCreatingOrg(false);
      }
    }
  }

  async function handleCreateTeam(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedOrg || !teamName.trim()) return;
    try {
      const team = await api.organizations.createTeam(selectedOrg.id, {
        name: teamName.trim(),
        slug: teamSlug || slugify(teamName),
      });
      await qc.invalidateQueries({ queryKey: queryKeys.organizations.teams(selectedOrg.id) });
      setTeamName('');
      setTeamSlug('');
      setShowCreateTeam(false);
      notify.success(`Team "${team.name}" created`);
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  async function handleAddMember(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedTeam || !memberUserId.trim()) return;
    try {
      await api.teams.addMember(selectedTeam.id, {
        userId: memberUserId.trim(),
        role: memberRole,
      });
      await qc.invalidateQueries({ queryKey: queryKeys.organizations.members(selectedTeam.id) });
      setMemberUserId('');
      setMemberRole('member');
      setShowAddMember(false);
      notify.success('Member added');
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  async function handleRemoveMember(userId: string) {
    if (!selectedTeam) return;
    try {
      await api.teams.removeMember(selectedTeam.id, userId);
      await qc.invalidateQueries({ queryKey: queryKeys.organizations.members(selectedTeam.id) });
      notify.success('Member removed');
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  async function handleDeleteTeam(targetTeamId: string): Promise<boolean> {
    try {
      await api.teams.delete(targetTeamId);
      await qc.invalidateQueries({ queryKey: queryKeys.organizations.teams(selectedOrg?.id ?? '') });
      if (selectedTeam?.id === targetTeamId) {
        setSelectedTeam(null);
      }
      notify.success('Team deleted');
      return true;
    } catch (err) {
      notify.error((err as Error).message);
      return false;
    }
  }

  async function confirmDeleteTeam() {
    const target = teamPendingDelete;
    if (!target || isDeletingTeam) return;
    setIsDeletingTeam(true);
    try {
      const ok = await handleDeleteTeam(target.id);
      if (ok) setTeamPendingDelete(null);
    } finally {
      setIsDeletingTeam(false);
    }
  }

  const orgsPaused = organizations.length === 0 && orgsQuery.fetchStatus === 'paused' && !orgsQuery.isError;
  const teamsPaused = teams.length === 0 && teamsQuery.fetchStatus === 'paused' && !teamsQuery.isError;
  const membersPaused = members.length === 0 && membersQuery.fetchStatus === 'paused' && !membersQuery.isError;

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background p-8">
      <div className="mx-auto max-w-5xl">
        <div className="mb-8 flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold">Teams</h1>
            <p className="text-muted-foreground mt-1">Manage organizations, teams, and memberships</p>
          </div>
          <Button onClick={() => { createOrgGeneration.current++; setShowCreateOrg(true); }}>
            <Plus className="h-4 w-4" />
            New Organization
          </Button>
        </div>

        <div className="grid grid-cols-3 gap-6">
          <div className="col-span-1">
            <h2 className="mb-3 text-sm font-semibold uppercase text-muted-foreground">Organizations</h2>
            {orgsPaused ? (
              <p role="status" className="text-sm text-muted-foreground">
                Waiting for connectivity to load organizations.
              </p>
            ) : orgsQuery.isError && organizations.length === 0 ? (
              <ReadErrorAlert
                title={
                  orgsQuery.data === undefined
                    ? 'Could not load organizations.'
                    : 'Could not refresh organizations.'
                }
                error={orgsQuery.error}
                retryLabel="Retry organizations"
                retryingLabel="Retrying organizations..."
                isFetching={Boolean(orgsQuery.isFetching)}
                onRetry={() => void orgsQuery.refetch()}
              />
            ) : organizations.length === 0 ? (
              <p className="text-sm text-muted-foreground">No organizations yet.</p>
            ) : (
              <div className="space-y-2">
                {orgsQuery.isError && (
                  <ReadErrorAlert
                    title="Could not refresh organizations. Showing cached organizations."
                    error={orgsQuery.error}
                    retryLabel="Retry organizations"
                    retryingLabel="Retrying organizations..."
                    isFetching={Boolean(orgsQuery.isFetching)}
                    onRetry={() => void orgsQuery.refetch()}
                  />
                )}
                <div className="space-y-1">
                  {organizations.map(org => (
                    <button
                      key={org.id}
                      type="button"
                      onClick={() => handleSelectOrg(org)}
                      className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                        selectedOrg?.id === org.id
                          ? 'bg-primary text-primary-foreground'
                          : 'hover:bg-muted'
                      }`}
                    >
                      {org.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {selectedOrg && (
              <>
                <h2 className="mb-3 mt-6 text-sm font-semibold uppercase text-muted-foreground">Teams</h2>
                {teamsQuery.isLoading && teams.length === 0 ? (
                  <div role="status" className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Loading teams...</span>
                  </div>
                ) : teamsPaused ? (
                  <p role="status" className="text-sm text-muted-foreground">
                    Waiting for connectivity to load teams.
                  </p>
                ) : teamsQuery.isError && teams.length === 0 ? (
                  <ReadErrorAlert
                    title={
                      teamsQuery.data === undefined
                        ? 'Could not load teams.'
                        : 'Could not refresh teams.'
                    }
                    error={teamsQuery.error}
                    retryLabel="Retry teams"
                    retryingLabel="Retrying teams..."
                    isFetching={Boolean(teamsQuery.isFetching)}
                    onRetry={() => void teamsQuery.refetch()}
                  />
                ) : (
                  <div className="space-y-2">
                    {teamsQuery.isError && (
                      <ReadErrorAlert
                        title="Could not refresh teams. Showing cached teams."
                        error={teamsQuery.error}
                        retryLabel="Retry teams"
                        retryingLabel="Retrying teams..."
                        isFetching={Boolean(teamsQuery.isFetching)}
                        onRetry={() => void teamsQuery.refetch()}
                      />
                    )}
                    <div className="space-y-1">
                      {teams.length === 0 ? (
                        <p className="text-sm text-muted-foreground">No teams yet.</p>
                      ) : (
                        teams.map(team => (
                          <div key={team.id} className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setSelectedTeam(team)}
                              className={`flex-1 rounded-md px-3 py-2 text-left text-sm transition-colors ${
                                selectedTeam?.id === team.id
                                  ? 'bg-primary text-primary-foreground'
                                  : 'hover:bg-muted'
                              }`}
                            >
                              {team.name}
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete team ${team.name}`}
                              onClick={() => setTeamPendingDelete(team)}
                              className="rounded-md p-1 text-muted-foreground hover:text-destructive"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="w-full"
                        onClick={() => setShowCreateTeam(true)}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add Team
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="col-span-2">
            {selectedTeam ? (
              <>
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h2 className="text-lg font-semibold">{selectedTeam.name}</h2>
                    <p className="text-xs text-muted-foreground">Slug: {selectedTeam.slug}</p>
                  </div>
                  <Button size="sm" onClick={() => setShowAddMember(true)}>
                    <UserPlus className="h-4 w-4" />
                    Add Member
                  </Button>
                </div>

                {membersQuery.isLoading && members.length === 0 ? (
                  <div
                    role="status"
                    className="flex items-center justify-center gap-2 rounded-lg border border-dashed p-8 text-sm text-muted-foreground"
                  >
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Loading members...</span>
                  </div>
                ) : membersPaused ? (
                  <div
                    role="status"
                    className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground"
                  >
                    Waiting for connectivity to load members.
                  </div>
                ) : membersQuery.isError && members.length === 0 ? (
                  <ReadErrorAlert
                    title={
                      membersQuery.data === undefined
                        ? 'Could not load members.'
                        : 'Could not refresh members.'
                    }
                    error={membersQuery.error}
                    retryLabel="Retry members"
                    retryingLabel="Retrying members..."
                    isFetching={Boolean(membersQuery.isFetching)}
                    onRetry={() => void membersQuery.refetch()}
                  />
                ) : (
                  <div className="space-y-3">
                    {membersQuery.isError && (
                      <ReadErrorAlert
                        title="Could not refresh members. Showing cached members."
                        error={membersQuery.error}
                        retryLabel="Retry members"
                        retryingLabel="Retrying members..."
                        isFetching={Boolean(membersQuery.isFetching)}
                        onRetry={() => void membersQuery.refetch()}
                      />
                    )}
                    {members.length === 0 ? (
                      <div className="rounded-lg border border-dashed p-8 text-center">
                        <Users className="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
                        <p className="text-sm text-muted-foreground">No members yet.</p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {members.map(member => (
                          <div
                            key={member.id}
                            className="flex items-center justify-between rounded-lg border bg-card p-3"
                          >
                            <div className="flex items-center gap-3">
                              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-muted">
                                <Users className="h-4 w-4 text-muted-foreground" />
                              </div>
                              <div>
                                <p className="text-sm font-medium">{member.userId}</p>
                                <p className="text-xs text-muted-foreground">
                                  Joined {new Date(member.joinedAt).toLocaleDateString()}
                                </p>
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
                                member.role === 'owner' ? 'glass-badge glass-badge-medium' :
                                member.role === 'admin' ? 'glass-badge glass-badge-active' :
                                'glass-badge'
                              }`}>
                                {member.role === 'owner' && <Shield className="h-3 w-3" />}
                                {member.role}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleRemoveMember(member.userId)}
                                className="rounded-md p-1 text-muted-foreground hover:text-destructive"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="flex h-64 items-center justify-center rounded-lg border border-dashed">
                <p className="text-muted-foreground">Select a team to manage members</p>
              </div>
            )}
          </div>
        </div>

        {showCreateOrg && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="w-full max-w-md rounded-lg bg-background p-6 shadow-lg">
              <h2 className="mb-4 text-lg font-semibold">Create Organization</h2>
              <form onSubmit={handleCreateOrg}>
                <div className="space-y-4">
                  <div>
                    <label className="mb-1 block text-sm font-medium">Name</label>
                    <input
                      type="text"
                      value={orgName}
                      onChange={e => { setOrgName(e.target.value); setOrgSlug(slugify(e.target.value)); }}
                      placeholder="Acme Corp"
                      required
                      className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-medium">Slug</label>
                    <input
                      type="text"
                      value={orgSlug}
                      onChange={e => setOrgSlug(e.target.value)}
                      placeholder="acme-corp"
                      required
                      className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                    />
                  </div>
                </div>
                <div className="mt-4 flex justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => { cancelledCreateOrgGeneration.current = createOrgGeneration.current; createOrgGeneration.current++; pendingCreateOrg.current = null; setCreatingOrg(false); setShowCreateOrg(false); }}>Cancel</Button>
                  <Button type="submit" disabled={creatingOrg}>Create</Button>
                </div>
              </form>
            </div>
          </div>
        )}

        {showCreateTeam && selectedOrg && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="w-full max-w-md rounded-lg bg-background p-6 shadow-lg">
              <h2 className="mb-4 text-lg font-semibold">Create Team</h2>
              <form onSubmit={handleCreateTeam}>
                <div className="space-y-4">
                  <div>
                    <label className="mb-1 block text-sm font-medium">Name</label>
                    <input
                      type="text"
                      value={teamName}
                      onChange={e => { setTeamName(e.target.value); setTeamSlug(slugify(e.target.value)); }}
                      placeholder="Engineering"
                      required
                      className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-medium">Slug</label>
                    <input
                      type="text"
                      value={teamSlug}
                      onChange={e => setTeamSlug(e.target.value)}
                      placeholder="engineering"
                      required
                      className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                    />
                  </div>
                </div>
                <div className="mt-4 flex justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => setShowCreateTeam(false)}>Cancel</Button>
                  <Button type="submit">Create</Button>
                </div>
              </form>
            </div>
          </div>
        )}

        {showAddMember && selectedTeam && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="w-full max-w-md rounded-lg bg-background p-6 shadow-lg">
              <h2 className="mb-4 text-lg font-semibold">Add Member</h2>
              <form onSubmit={handleAddMember}>
                <div className="space-y-4">
                  <div>
                    <label className="mb-1 block text-sm font-medium">User ID</label>
                    <input
                      type="text"
                      value={memberUserId}
                      onChange={e => setMemberUserId(e.target.value)}
                      placeholder="User UUID"
                      required
                      className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-medium">Role</label>
                    <select
                      value={memberRole}
                      onChange={e => setMemberRole(e.target.value as 'owner' | 'admin' | 'member')}
                      className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                    >
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
                      <option value="owner">Owner</option>
                    </select>
                  </div>
                </div>
                <div className="mt-4 flex justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => setShowAddMember(false)}>Cancel</Button>
                  <Button type="submit">Add</Button>
                </div>
              </form>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={teamPendingDelete !== null}
          onConfirm={() => { void confirmDeleteTeam(); }}
          onCancel={() => { if (!isDeletingTeam) setTeamPendingDelete(null); }}
          title={`Delete team ${teamPendingDelete?.name ?? ''}?`}
          description={`${teamPendingDelete?.name ?? ''} will be permanently deleted: its memberships are removed, its governance and grants are revoked, and surviving descendant habitats are re-enrolled under fresh custody. This cannot be undone.`}
          confirmLabel="Delete"
          cancelLabel="Cancel"
          variant="danger"
        />
      </div>
    </div>
  );
}
