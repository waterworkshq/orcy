import * as commentRepo from "../repositories/comment.js";
import * as commentMentionRepo from "../repositories/commentMention.js";
import { resolveMentions } from "./commentHelper.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { getTaskById, getHabitatIdForTask } from "../repositories/task.js";
import { notFound, forbidden, badRequest } from "../errors.js";
import { logger } from "../lib/logger.js";

type CommentCreatedHook = (comment: any, habitatId: string) => void;
const commentCreatedHooks: CommentCreatedHook[] = [];

/** Registers a hook invoked whenever a comment is created. Returns an unsubscribe function. */
export function onCommentCreated(hook: CommentCreatedHook): () => void {
  commentCreatedHooks.push(hook);
  return () => {
    const idx = commentCreatedHooks.indexOf(hook);
    if (idx >= 0) commentCreatedHooks.splice(idx, 1);
  };
}

/**
 * Add a comment to a task.
 * @param taskId - ID of the task
 * @param authorType - Whether the author is 'human' or 'agent'
 * @param authorId - ID of the comment author
 * @param content - Comment text
 * @param parentId - Optional parent comment ID for replies
 * @returns The created comment
 */
export function addComment(
  taskId: string,
  authorType: "human" | "agent" | "remote_human" | "remote_orcy",
  authorId: string,
  content: string,
  parentId?: string | null,
) {
  const task = getTaskById(taskId);
  if (!task) {
    throw notFound("Task not found");
  }

  if (parentId) {
    const parent = commentRepo.getCommentById(parentId);
    if (!parent) {
      throw notFound("Parent comment not found");
    }
    if (parent.taskId !== taskId) {
      throw badRequest("Parent comment belongs to a different task");
    }
  }

  let comment;
  if (parentId) {
    comment = commentRepo.createReplyComment({
      taskId,
      parentId,
      authorType,
      authorId,
      content,
    });
    if (!comment) {
      throw notFound("Parent comment not found");
    }
  } else {
    comment = commentRepo.createComment({
      taskId,
      authorType,
      authorId,
      content,
      parentId: parentId || null,
    });
  }

  const resolvedMentions = resolveMentions(content);
  const createdMentions = commentMentionRepo.createMentions(
    resolvedMentions.map((mention) => ({
      commentId: comment.id,
      mentionedType: mention.mentionedType,
      mentionedId: mention.mentionedId,
      mentionText: mention.mentionText,
    })),
  );
  const mentions = createdMentions.map((created) => ({
    ...created,
    mentionedName: resolvedMentions.find(
      (m) => m.mentionedId === created.mentionedId && m.mentionedType === created.mentionedType,
    )?.mentionedName,
  }));

  const enrichedComment = { ...comment, mentions };

  const habitatId = getHabitatIdForTask(taskId);
  if (habitatId) {
    sseBroadcaster.publish(habitatId, {
      type: "task.commented",
      data: { taskId, comment: enrichedComment },
    });

    for (const mention of mentions) {
      sseBroadcaster.publish(habitatId, {
        type: "task.mentioned",
        data: {
          taskId,
          commentId: comment.id,
          authorType: comment.authorType,
          authorId: comment.authorId,
          mentionedType: mention.mentionedType,
          mentionedId: mention.mentionedId,
          mentionedName: mention.mentionedName ?? mention.mentionText.slice(1),
          habitatId,
          commentContent: comment.content,
        },
      });
    }

    for (const hook of commentCreatedHooks) {
      try {
        hook(enrichedComment, habitatId);
      } catch (err) {
        logger.error({ err }, "Comment created hook failed");
      }
    }
  }

  return enrichedComment;
}

/**
 * Get comments for a task with pagination.
 * @param taskId - ID of the task
 * @param limit - Maximum number of comments to return
 * @param offset - Number of comments to skip
 * @returns Paginated comment list
 */
export function getComments(taskId: string, limit?: number, offset?: number) {
  return commentRepo.getCommentsByTaskId(taskId, limit, offset);
}

/**
 * Edit the content of an existing comment. Only the original author can edit,
 * and the comment must belong to the required URL Task.
 * @param taskId - ID of the Task the comment must belong to
 * @param commentId - ID of the comment to edit
 * @param authorType - Author type of the requester
 * @param authorId - ID of the requester
 * @param content - New comment text
 * @returns The updated comment
 */
export function editComment(
  taskId: string,
  commentId: string,
  authorType: "human" | "agent",
  authorId: string,
  content: string,
) {
  const comment = commentRepo.getCommentById(commentId);
  if (!comment || comment.taskId !== taskId) {
    throw notFound("Comment not found");
  }

  if (comment.authorType !== authorType || comment.authorId !== authorId) {
    throw forbidden("Not authorized to edit this comment");
  }

  const updated = commentRepo.updateComment(taskId, commentId, authorType, authorId, content);
  if (!updated) {
    throw notFound("Comment not found");
  }
  return updated;
}

/**
 * Delete a comment. Only the original author can delete, the comment must
 * belong to the required URL Task, and the deletion publishes its single root
 * event only after the final statement actually matched.
 * @param taskId - ID of the Task the comment must belong to
 * @param commentId - ID of the comment to delete
 * @param authorType - Author type of the requester
 * @param authorId - ID of the requester
 * @returns The delete result
 */
export function removeComment(
  taskId: string,
  commentId: string,
  authorType: "human" | "agent",
  authorId: string,
) {
  const comment = commentRepo.getCommentById(commentId);
  if (!comment || comment.taskId !== taskId) {
    throw notFound("Comment not found");
  }

  if (comment.authorType !== authorType || comment.authorId !== authorId) {
    throw forbidden("Not authorized to delete this comment");
  }

  const result = commentRepo.deleteComment(taskId, commentId, authorType, authorId);
  if (!result) {
    throw notFound("Comment not found");
  }

  const habitatId = getHabitatIdForTask(comment.taskId);
  if (habitatId) {
    sseBroadcaster.publish(habitatId, {
      type: "task.comment_deleted",
      data: { taskId: comment.taskId, commentId },
    });
  }

  return result;
}
