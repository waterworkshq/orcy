import { describe, it, expect } from 'vitest';
import { toolProperties } from "../../test/builders.js";
import * as worktree from '../../tools/worktree.js';
import { WORKTREE_DISPATCH_TOOL, WORKTREE_ACTIONS } from '../../tools/worktree-dispatch.js';

describe('WORKTREE_DISPATCH_TOOL', () => {
  it('has the correct name', () => {
    expect(WORKTREE_DISPATCH_TOOL.name).toBe('orcy_worktree');
  });

  it('includes get-worktree action in the enum', () => {
    const actionProp = toolProperties(WORKTREE_DISPATCH_TOOL).action as {
      enum?: string[];
    };
    expect(actionProp.enum).toEqual(['get-worktree']);
  });

  it('requires action', () => {
    expect(WORKTREE_DISPATCH_TOOL.inputSchema.required).toContain('action');
  });
});

describe('WORKTREE_ACTIONS', () => {
  it('routes get-worktree to habitatGetWorktree', () => {
    expect(WORKTREE_ACTIONS['get-worktree']).toBe(worktree.habitatGetWorktree);
  });

  it('has exactly 1 action', () => {
    expect(Object.keys(WORKTREE_ACTIONS)).toHaveLength(1);
  });

  it('every action maps to a function', () => {
    for (const handler of Object.values(WORKTREE_ACTIONS)) {
      expect(typeof handler).toBe('function');
    }
  });
});
