// @ts-nocheck
import { executeCandidateContact, executeCandidateEmailLookup, listRecruitingAccountContacts } from "@rakazo/adapters";
import { recruitingContactFacets, updateRecruitingContactTags } from "@rakazo/domain/candidates";
import { createRecruitingCandidateNote, deleteRecruitingCandidateNote, getRecruitingRoleCandidates, listRecruitingCandidateFocus, listRecruitingCandidateNotes, listRecruitingCandidateSources, listRecruitingCandidates, listRecruitingProfileActivity, notifyRecruitingChange, readCandidateMailMaterials, readRecruitingSource, readRoleResumeHolders, recordRecruitingProfileView, setRecruitingCandidateFocus, setRecruitingCandidateShortlist, updateRecruitingCandidateNote } from "../recruiting.js";
import { resolveThreadTarget } from "../thread-target.js";

export function recruitingCandidatesRoutes(host: any) {
  const { deps, authed } = host;
  return {
      candidateContact: authed.recruiting.candidateContact.handler(async ({ context, input }) =>
        executeCandidateContact(
          {
            prisma: deps.prisma,
            connectors: deps.connectors,
            signal: context.signal,
            stillAuthorized: async () => !context.stillAuthorized || context.stillAuthorized(),
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input.command,
        ),
      ),
      findEmails: authed.recruiting.findEmails.handler(async ({ context, input }) =>
        executeCandidateEmailLookup(
          {
            prisma: deps.prisma,
            connectors: deps.connectors,
            jobs: deps.jobs,
            stillAuthorized: async () => !context.stillAuthorized || context.stillAuthorized(),
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input.command,
        ),
      ),
      contacts: {
        list: authed.recruiting.contacts.list.handler(({ context, input }) =>
          listRecruitingAccountContacts(deps.prisma, context.actor, input),
        ),
        facets: authed.recruiting.contacts.facets.handler(({ context }) =>
          recruitingContactFacets(deps.prisma, context.actor),
        ),
        updateTags: authed.recruiting.contacts.updateTags.handler(({ context, input }) =>
          updateRecruitingContactTags(deps.prisma, context.actor, input),
        ),
      },
      readSource: authed.recruiting.readSource.handler(({ context, input }) =>
        readRecruitingSource(deps, context.actor, input),
      ),
      listCandidates: authed.recruiting.listCandidates.handler(({ context, input }) =>
        listRecruitingCandidates(deps, context.actor, input, { people: true }),
      ),
      roleCandidates: authed.recruiting.roleCandidates.handler(async ({ context, input }) =>
        getRecruitingRoleCandidates(
          {
            prisma: deps.prisma,
            artifacts: deps.artifacts,
            connectors: deps.connectors,
            firstPartyMcpUrl: deps.env.firstPartyMcpUrl,
            signal: context.signal,
            stillAuthorized: context.stillAuthorized,
            reauthorize: () => resolveThreadTarget(deps.prisma, context.actor, input),
          },
          context.actor,
          await resolveThreadTarget(deps.prisma, context.actor, input),
          input,
        ),
      ),
      listCandidateSources: authed.recruiting.listCandidateSources.handler(({ context, input }) =>
        listRecruitingCandidateSources(deps, context.actor, input),
      ),
      setCandidateShortlist: authed.recruiting.setCandidateShortlist.handler(
        async ({ context, input }) => {
          const saved = await setRecruitingCandidateShortlist(deps.prisma, context.actor, input);
          await notifyRecruitingChange(deps, context.actor, input.threadId);
          return saved;
        },
      ),
      focus: {
        list: authed.recruiting.focus.list.handler(({ context, input }) =>
          listRecruitingCandidateFocus(deps.prisma, context.actor, input),
        ),
        set: authed.recruiting.focus.set.handler(({ context, input }) =>
          setRecruitingCandidateFocus(deps.prisma, context.actor, input),
        ),
      },
      notes: {
        materials: authed.recruiting.notes.materials.handler(({ context, input }) =>
          readCandidateMailMaterials(deps.prisma, context.actor, input),
        ),
        resumeHolders: authed.recruiting.notes.resumeHolders.handler(({ context, input }) =>
          readRoleResumeHolders(deps.prisma, context.actor, input),
        ),
        list: authed.recruiting.notes.list.handler(({ context, input }) =>
          listRecruitingCandidateNotes(deps.prisma, context.actor, input),
        ),
        create: authed.recruiting.notes.create.handler(({ context, input }) =>
          createRecruitingCandidateNote(deps.prisma, context.actor, input),
        ),
        update: authed.recruiting.notes.update.handler(({ context, input }) =>
          updateRecruitingCandidateNote(deps.prisma, context.actor, input),
        ),
        delete: authed.recruiting.notes.delete.handler(({ context, input }) =>
          deleteRecruitingCandidateNote(deps.prisma, context.actor, input),
        ),
      },
      profileActivity: {
        list: authed.recruiting.profileActivity.list.handler(({ context, input }) =>
          listRecruitingProfileActivity(deps.prisma, context.actor, input),
        ),
        recordView: authed.recruiting.profileActivity.recordView.handler(({ context, input }) =>
          recordRecruitingProfileView(deps.prisma, context.actor, input),
        ),
      },
  };
}
