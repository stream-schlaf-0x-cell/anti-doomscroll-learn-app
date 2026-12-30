import type { ReadingInteraction } from './types';

/** The optimistic card and the persisted interaction must agree, including on undo. */
export function applyArticleVote(
  current: ReadingInteraction,
  direction: 'up' | 'down' | 'clear',
  itemSnapshot?: ReadingInteraction['itemSnapshot']
): ReadingInteraction {
  const voteFeedback = (current.voteScore === 1 && current.feedback === 'more_like_this') ||
    (current.voteScore === -1 && current.feedback === 'less_like_this');
  return {
    ...current,
    voteScore: direction === 'up' ? 1 : direction === 'down' ? -1 : 0,
    feedback: direction === 'up' ? 'more_like_this' : direction === 'down' ? 'less_like_this'
      : voteFeedback ? 'neutral' : current.feedback,
    upvotedAt: direction === 'up' ? (current.upvotedAt ?? new Date().toISOString()) : undefined,
    itemSnapshot: itemSnapshot ?? current.itemSnapshot
  };
}
