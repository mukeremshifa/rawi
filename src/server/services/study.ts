import { and, asc, eq, inArray } from 'drizzle-orm';
import { blocks, itemResults, materialVersions, preferences, topics } from '../db/schema';
import type { ReadDb } from '../db/client';
import { reads } from '../db/reads';
import { notFound } from '../errors';
import type { DocumentBlock } from '../../shared/contracts/document';
import type { ReadingPlace, TopicDepth, TopicStudy } from '../../shared/contracts/outline';
import { sectionMastery } from '../../shared/domain/mastery';
import { courseSectionsFrom, courseSectionsRead } from './knowledge/course';
import { liveLinksFrom, liveLinksRead } from './outline/links';

/** Reading pace for the time a section takes, in words a minute. A token is about three quarters of a word. */
const WORDS_PER_MINUTE = 230;
const RANK: Record<TopicDepth, number> = { introduces: 0, covers: 1, mentions: 2 };

/**
 * A topic's theory: the sections that introduce or cover it, in reading order, with their blocks,
 * digest and mastery, and the sections that only mention it. Two round trips, the second only
 * when the topic has sections to read.
 */
export async function topicStudy(db: ReadDb, workspaceId: string, courseId: string, topicId: string) {
  const scope = { workspaceId, courseId };
  const r = await reads(db, {
    topic: db
      .select({ id: topics.id })
      .from(topics)
      .where(and(eq(topics.workspaceId, workspaceId), eq(topics.courseId, courseId), eq(topics.id, topicId))),
    links: liveLinksRead(db, scope),
    sections: courseSectionsRead(db, scope),
    versions: db
      .select({ id: materialVersions.id, pagination: materialVersions.pagination })
      .from(materialVersions)
      .where(and(eq(materialVersions.workspaceId, workspaceId), eq(materialVersions.courseId, courseId))),
    prefs: db
      .select({ timezone: preferences.timezone })
      .from(preferences)
      .where(eq(preferences.workspaceId, workspaceId)),
  });
  if (!r.topic.length) throw notFound();
  const timezone = r.prefs[0]?.timezone ?? 'UTC';
  const pagination = new Map(r.versions.map(v => [v.id, v.pagination]));
  // Links come in reading order. A section linked more than once keeps its deepest link, in its place.
  const deepest = new Map<string, ReturnType<typeof liveLinksFrom>[number]>();
  for (const l of liveLinksFrom(r.links, courseSectionsFrom(r.sections))) {
    if (l.topicId !== topicId) continue;
    const held = deepest.get(l.section.id);
    if (!held || RANK[l.depth] < RANK[held.depth]) deepest.set(l.section.id, l);
  }
  const linked = [...deepest.values()];
  const taught = linked.filter(l => l.depth !== 'mentions');
  const mentions: ReadingPlace[] = linked
    .filter(l => l.depth === 'mentions')
    .map(({ section: s, depth }) => ({
      materialId: s.materialId,
      versionId: s.versionId,
      materialTitle: s.title,
      heading: s.heading,
      blockId: s.blockIds[0] ?? null,
      sectionKey: s.key,
      depth,
    }));
  if (!taught.length) return { topicId, courseId, sections: [], mentions } satisfies TopicStudy;

  const second = await reads(db, {
    blocks: db
      .select({
        id: blocks.id,
        ordinal: blocks.ordinal,
        parentId: blocks.parentId,
        type: blocks.type,
        content: blocks.content,
        sources: blocks.sources,
        flags: blocks.flags,
      })
      .from(blocks)
      .where(
        and(
          eq(blocks.workspaceId, workspaceId),
          inArray(
            blocks.id,
            taught.flatMap(l => l.section.blockIds),
          ),
        ),
      )
      .orderBy(asc(blocks.ordinal)),
    results: db
      .select({
        materialId: itemResults.materialId,
        key: itemResults.sectionKey,
        score: itemResults.score,
        mode: itemResults.mode,
        usedHint: itemResults.usedHint,
        languageSupport: itemResults.languageSupport,
        at: itemResults.at,
      })
      .from(itemResults)
      .where(
        and(
          eq(itemResults.workspaceId, workspaceId),
          inArray(itemResults.materialId, [...new Set(taught.map(l => l.section.materialId))]),
        ),
      ),
  });
  const byId = new Map((second.blocks as DocumentBlock[]).map(b => [b.id, b]));
  const sections: TopicStudy['sections'] = taught.map(({ section: s, depth }) => {
    const mastery = sectionMastery(
      second.results.filter(x => x.materialId === s.materialId && x.key === s.key),
      timezone,
    );
    return {
      id: s.id,
      materialId: s.materialId,
      versionId: s.versionId,
      materialTitle: s.title,
      key: s.key,
      heading: s.heading,
      depth: depth === 'introduces' ? 'introduces' : 'covers',
      summary: s.summary,
      keyTerms: s.keyTerms,
      minutes: Math.max(1, Math.round((s.tokens * 0.75) / WORDS_PER_MINUTE)),
      pagination: pagination.get(s.versionId) ?? 'none',
      blocks: s.blockIds.flatMap(id => byId.get(id) ?? []),
      level: mastery.level,
      dueOn: mastery.dueOn,
    };
  });
  return { topicId, courseId, sections, mentions } satisfies TopicStudy;
}
