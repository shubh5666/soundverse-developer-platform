import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, RequestError } from '../api';
import type { TeamMember, User } from '../types';

export function TeamPanel({ members, user, onChanged }: { members: TeamMember[]; user: User; onChanged: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'owner' | 'developer'>('developer');
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  const invite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setError(undefined); setWorking(true);
    try { await api.inviteTeamMember({ email, role }); setEmail(''); await onChanged(); }
    catch (caught) { setError(caught instanceof RequestError ? caught.message : 'Could not create the invitation.'); }
    finally { setWorking(false); }
  };
  const owner = user.role === 'owner';
  return <section className="panel split-panel">
    <div>
      <p className="eyebrow">Account access</p><h2>Team members</h2>
      <p className="muted">Owners manage keys, webhooks, and invitations. Developers share account access with read-only management permissions.</p>
      {owner ? <form className="key-form" onSubmit={invite}>
        <label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
        <label>Role<select value={role} onChange={(event) => setRole(event.target.value as 'owner' | 'developer')}><option value="developer">Developer</option><option value="owner">Owner</option></select></label>
        <button className="primary" type="submit" disabled={working}>Invite member</button>
      </form> : <p className="alert warning">Only an owner can invite members or change account-management access.</p>}
      {error ? <p className="alert error">{error}</p> : null}
    </div>
    <div className="table-wrap"><table><caption className="sr-only">Team members</caption><thead><tr><th>Member</th><th>Role</th></tr></thead><tbody>
      {members.map((member) => <tr key={member.id}><td><strong>{member.display_name}</strong><small>{member.email}</small></td><td><span className="badge good-badge">{member.role}</span></td></tr>)}
      {!members.length ? <tr><td colSpan={2} className="empty">No team members yet.</td></tr> : null}
    </tbody></table></div>
  </section>;
}
