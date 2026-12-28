/**
 * Authoritative three-role declarative workflow state graph extracted verbatim
 * from `.memory/architecture/ve-lesson-backprop-redesign-plan.md`.
 * @module dsh-host-ve-lab/workflow-graph
 */

import type { WorkflowStateGraph, WorkflowStateNode, WorkflowStateTransition } from './types.ts'

/** Authoritative 34-node, 43-edge, 20-stage VoiceEdge workflow state graph. */
export const WORKFLOW_STATE_GRAPH: WorkflowStateGraph = {
  schema_version: 2,
  roles: {
    foreman: {
      initial_node_id: 'foreman:startup_gate:F0',
      nodes: [
        {
          node_id: 'foreman:startup_gate:F0',
          role: 'foreman',
          stage: 'foreman:startup_gate',
          substage: 'F0',
          is_terminal: false,
          stage_sop_ref: 'foreman:startup_gate',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'foreman:drafting:F1',
          role: 'foreman',
          stage: 'foreman:drafting',
          substage: 'F1',
          is_terminal: false,
          stage_sop_ref: 'foreman:drafting',
          allowed_review_scopes: [
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'foreman:revising:F2',
          role: 'foreman',
          stage: 'foreman:revising',
          substage: 'F2',
          is_terminal: false,
          stage_sop_ref: 'foreman:revising',
          allowed_review_scopes: [
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'foreman:ready_to_freeze:F3',
          role: 'foreman',
          stage: 'foreman:ready_to_freeze',
          substage: 'F3',
          is_terminal: false,
          stage_sop_ref: 'foreman:ready_to_freeze',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'foreman:frozen:F4_FROZEN',
          role: 'foreman',
          stage: 'foreman:frozen',
          substage: 'F4_FROZEN',
          is_terminal: true,
          stage_sop_ref: 'foreman:frozen',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'foreman:closed:F5_CLOSED',
          role: 'foreman',
          stage: 'foreman:closed',
          substage: 'F5_CLOSED',
          is_terminal: true,
          stage_sop_ref: 'foreman:closed',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
      ],
      transitions: [
        {
          edge_id: 'F0_to_F1',
          from_node_id: 'foreman:startup_gate:F0',
          to_node_id: 'foreman:drafting:F1',
          to_stage: 'foreman:drafting',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'F1_to_F3',
          from_node_id: 'foreman:drafting:F1',
          to_node_id: 'foreman:ready_to_freeze:F3',
          to_stage: 'foreman:ready_to_freeze',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'state.json',
              'versions/v*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'gate_8_lesson_deliberation',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'F2_to_F3',
          from_node_id: 'foreman:revising:F2',
          to_node_id: 'foreman:ready_to_freeze:F3',
          to_stage: 'foreman:ready_to_freeze',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'state.json',
              'versions/v*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'gate_8_lesson_deliberation',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'F3_to_F2',
          from_node_id: 'foreman:ready_to_freeze:F3',
          to_node_id: 'foreman:revising:F2',
          to_stage: 'foreman:revising',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
      ],
    },
    'audit-lead': {
      initial_node_id: 'audit:startup_gate:A0',
      nodes: [
        {
          node_id: 'audit:startup_gate:A0',
          role: 'audit-lead',
          stage: 'audit:startup_gate',
          substage: 'A0',
          is_terminal: false,
          stage_sop_ref: 'audit:startup_gate',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'audit:reviewing:A1_DRAFT_INSPECT',
          role: 'audit-lead',
          stage: 'audit:reviewing',
          substage: 'A1_DRAFT_INSPECT',
          is_terminal: false,
          stage_sop_ref: 'audit:reviewing',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'audit:reviewing:A2_PASS1_DISPATCH',
          role: 'audit-lead',
          stage: 'audit:reviewing',
          substage: 'A2_PASS1_DISPATCH',
          is_terminal: false,
          stage_sop_ref: 'audit:reviewing',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass1',
          ],
        },
        {
          node_id: 'audit:reviewing:A3_PASS2_SWAP',
          role: 'audit-lead',
          stage: 'audit:reviewing',
          substage: 'A3_PASS2_SWAP',
          is_terminal: false,
          stage_sop_ref: 'audit:reviewing',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass2',
          ],
        },
        {
          node_id: 'audit:reviewing:A4_PASS3_CROSS_EXAM',
          role: 'audit-lead',
          stage: 'audit:reviewing',
          substage: 'A4_PASS3_CROSS_EXAM',
          is_terminal: false,
          stage_sop_ref: 'audit:reviewing',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass3',
          ],
        },
        {
          node_id: 'audit:reviewing:A5_BLIND_RECHECK',
          role: 'audit-lead',
          stage: 'audit:reviewing',
          substage: 'A5_BLIND_RECHECK',
          is_terminal: false,
          stage_sop_ref: 'audit:reviewing',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'recheck',
            'pass1',
            'pass2',
            'pass3',
          ],
        },
        {
          node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
          role: 'audit-lead',
          stage: 'audit:reviewing',
          substage: 'A6_AUDIT_CLOSURE',
          is_terminal: false,
          stage_sop_ref: 'audit:reviewing',
          allowed_review_scopes: [
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'audit:finalized:A7',
          role: 'audit-lead',
          stage: 'audit:finalized',
          substage: 'A7',
          is_terminal: false,
          stage_sop_ref: 'audit:finalized',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'audit:post_finalize_rework:A8_REWORK_START',
          role: 'audit-lead',
          stage: 'audit:post_finalize_rework',
          substage: 'A8_REWORK_START',
          is_terminal: false,
          stage_sop_ref: 'audit:post_finalize_rework',
          allowed_review_scopes: [
            'false_positive_check',
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'audit:post_finalize_rework:A8_REWORK_REVIEW',
          role: 'audit-lead',
          stage: 'audit:post_finalize_rework',
          substage: 'A8_REWORK_REVIEW',
          is_terminal: false,
          stage_sop_ref: 'audit:post_finalize_rework',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'recheck',
            'pass1',
            'pass2',
            'pass3',
          ],
        },
        {
          node_id: 'audit:post_finalize_rework:A8_REWORK_CLOSURE',
          role: 'audit-lead',
          stage: 'audit:post_finalize_rework',
          substage: 'A8_REWORK_CLOSURE',
          is_terminal: false,
          stage_sop_ref: 'audit:post_finalize_rework',
          allowed_review_scopes: [
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
      ],
      transitions: [
        {
          edge_id: 'A0_to_A1',
          from_node_id: 'audit:startup_gate:A0',
          to_node_id: 'audit:reviewing:A1_DRAFT_INSPECT',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A1_to_A2',
          from_node_id: 'audit:reviewing:A1_DRAFT_INSPECT',
          to_node_id: 'audit:reviewing:A2_PASS1_DISPATCH',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'state.json',
              'versions/v*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A2_to_A3',
          from_node_id: 'audit:reviewing:A2_PASS1_DISPATCH',
          to_node_id: 'audit:reviewing:A3_PASS2_SWAP',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A2_PASS1_DISPATCH',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A3_to_A4',
          from_node_id: 'audit:reviewing:A3_PASS2_SWAP',
          to_node_id: 'audit:reviewing:A4_PASS3_CROSS_EXAM',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A3_PASS2_SWAP',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass2',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A3_to_A6',
          from_node_id: 'audit:reviewing:A3_PASS2_SWAP',
          to_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A3_PASS2_SWAP',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                required_passes: [
                  'pass2',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A4_to_A5',
          from_node_id: 'audit:reviewing:A4_PASS3_CROSS_EXAM',
          to_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
          to_stage: 'audit:reviewing',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A4_PASS3_CROSS_EXAM',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass3',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A4_to_A6',
          from_node_id: 'audit:reviewing:A4_PASS3_CROSS_EXAM',
          to_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A4_PASS3_CROSS_EXAM',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                allow_non_pass_on: [
                  'read_only',
                  'max_rounds',
                  'user_intent_deviation',
                  'basis_stale',
                  'oscillation',
                ],
                required_passes: [
                  'pass3',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A5_to_A6',
          from_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
          to_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
          to_stage: 'audit:reviewing',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A5_BLIND_RECHECK',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                allow_non_pass_on: [
                  'max_rounds',
                  'user_intent_deviation',
                  'basis_stale',
                  'oscillation',
                ],
                required_passes: [
                  'recheck',
                ],
                defect_convergence_passes: [],
                require_disjoint_reviewers_across_rounds: false,
              },
              {
                review_scope: 'dual_review',
                substage: 'A5_BLIND_RECHECK',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                waive_on: [
                  'terminal_round_recheck_closed',
                  'max_rounds',
                  'user_intent_deviation',
                  'basis_stale',
                  'oscillation',
                ],
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A5_to_A5',
          from_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
          to_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
          to_stage: 'audit:reviewing',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A5_BLIND_RECHECK',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
                alternative_pass_sets: [
                  [
                    'recheck',
                  ],
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A6_to_A7',
          from_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
          to_node_id: 'audit:finalized:A7',
          to_stage: 'audit:finalized',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'reviews/rev-*.json',
              'reviews/rev-*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'gate_8_lesson_deliberation',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A7_to_A8_START',
          from_node_id: 'audit:finalized:A7',
          to_node_id: 'audit:post_finalize_rework:A8_REWORK_START',
          to_stage: 'audit:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A8_START_to_A8_REVIEW',
          from_node_id: 'audit:post_finalize_rework:A8_REWORK_START',
          to_node_id: 'audit:post_finalize_rework:A8_REWORK_REVIEW',
          to_stage: 'audit:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'versions/v*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A8_START_to_A7_FP',
          from_node_id: 'audit:post_finalize_rework:A8_REWORK_START',
          to_node_id: 'audit:finalized:A7',
          to_stage: 'audit:finalized',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'gate_8_lesson_deliberation',
            ],
            allow_false_positive_close: true,
          },
        },
        {
          edge_id: 'A8_REVIEW_to_A8_CLOSURE',
          from_node_id: 'audit:post_finalize_rework:A8_REWORK_REVIEW',
          to_node_id: 'audit:post_finalize_rework:A8_REWORK_CLOSURE',
          to_stage: 'audit:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A8_REWORK_REVIEW',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                allow_non_pass_on: [
                  'read_only',
                  'max_rounds',
                  'user_intent_deviation',
                  'basis_stale',
                  'oscillation',
                ],
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                  'recheck',
                ],
                require_disjoint_reviewers_across_rounds: true,
                waive_on: [
                  'terminal_round_recheck_closed',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A8_REVIEW_to_A8_REVIEW',
          from_node_id: 'audit:post_finalize_rework:A8_REWORK_REVIEW',
          to_node_id: 'audit:post_finalize_rework:A8_REWORK_REVIEW',
          to_stage: 'audit:post_finalize_rework',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'A8_REWORK_REVIEW',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                alternative_pass_sets: [
                  [
                    'recheck',
                  ],
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'A8_CLOSURE_to_A7',
          from_node_id: 'audit:post_finalize_rework:A8_REWORK_CLOSURE',
          to_node_id: 'audit:finalized:A7',
          to_stage: 'audit:finalized',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'reviews/rev-*.json',
              'reviews/rev-*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'draft_owner_match',
              'gate_8_lesson_deliberation',
            ],
            allow_false_positive_close: false,
          },
        },
      ],
    },
    'impl-lead': {
      initial_node_id: 'impl:startup_gate:I0',
      nodes: [
        {
          node_id: 'impl:startup_gate:I0',
          role: 'impl-lead',
          stage: 'impl:startup_gate',
          substage: 'I0',
          is_terminal: false,
          stage_sop_ref: 'impl:startup_gate',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:stage_0_preflight:I1',
          role: 'impl-lead',
          stage: 'impl:stage_0_preflight',
          substage: 'I1',
          is_terminal: false,
          stage_sop_ref: 'impl:stage_0_preflight',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:milestone_a:I2_RESEARCH',
          role: 'impl-lead',
          stage: 'impl:milestone_a',
          substage: 'I2_RESEARCH',
          is_terminal: false,
          stage_sop_ref: 'impl:milestone_a',
          allowed_review_scopes: [
            'milestone_a_shared_base',
            'existing_test_review',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'impl:milestone_a:I3_REVIEW',
          role: 'impl-lead',
          stage: 'impl:milestone_a',
          substage: 'I3_REVIEW',
          is_terminal: false,
          stage_sop_ref: 'impl:milestone_a',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass1',
            'pass2',
            'pass3',
          ],
        },
        {
          node_id: 'impl:milestone_b:I4_EXEC',
          role: 'impl-lead',
          stage: 'impl:milestone_b',
          substage: 'I4_EXEC',
          is_terminal: false,
          stage_sop_ref: 'impl:milestone_b',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:stage_3:I5_DUAL_REVIEW',
          role: 'impl-lead',
          stage: 'impl:stage_3',
          substage: 'I5_DUAL_REVIEW',
          is_terminal: false,
          stage_sop_ref: 'impl:stage_3',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass1',
            'pass2',
            'pass3',
            'recheck',
          ],
        },
        {
          node_id: 'impl:stage_4_compare:I6_COMPARE',
          role: 'impl-lead',
          stage: 'impl:stage_4_compare',
          substage: 'I6_COMPARE',
          is_terminal: false,
          stage_sop_ref: 'impl:stage_4_compare',
          allowed_review_scopes: [
            'stage_4_compare',
          ],
          allowed_passes: [
            'pass1',
            'pass2',
            'pass3',
          ],
        },
        {
          node_id: 'impl:stage_5_rework:I7_REWORK',
          role: 'impl-lead',
          stage: 'impl:stage_5_rework',
          substage: 'I7_REWORK',
          is_terminal: false,
          stage_sop_ref: 'impl:stage_5_rework',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass1',
            'pass2',
            'pass3',
            'recheck',
          ],
        },
        {
          node_id: 'impl:stage_6_finalize:I8_LESSON',
          role: 'impl-lead',
          stage: 'impl:stage_6_finalize',
          substage: 'I8_LESSON',
          is_terminal: false,
          stage_sop_ref: 'impl:stage_6_finalize',
          allowed_review_scopes: [
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'impl:stage_6_finalize:I9_FINALIZE',
          role: 'impl-lead',
          stage: 'impl:stage_6_finalize',
          substage: 'I9_FINALIZE',
          is_terminal: false,
          stage_sop_ref: 'impl:stage_6_finalize',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:finalized:I10',
          role: 'impl-lead',
          stage: 'impl:finalized',
          substage: 'I10',
          is_terminal: false,
          stage_sop_ref: 'impl:finalized',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:post_finalize_rework:R1_VERIFY_FEEDBACK',
          role: 'impl-lead',
          stage: 'impl:post_finalize_rework',
          substage: 'R1_VERIFY_FEEDBACK',
          is_terminal: false,
          stage_sop_ref: 'impl:post_finalize_rework',
          allowed_review_scopes: [
            'false_positive_check',
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
        {
          node_id: 'impl:post_finalize_rework:R2_INTERROGATE_ORIG_REVIEWERS',
          role: 'impl-lead',
          stage: 'impl:post_finalize_rework',
          substage: 'R2_INTERROGATE_ORIG_REVIEWERS',
          is_terminal: false,
          stage_sop_ref: 'impl:post_finalize_rework',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:post_finalize_rework:R3_UPSTREAM_TRIAGE',
          role: 'impl-lead',
          stage: 'impl:post_finalize_rework',
          substage: 'R3_UPSTREAM_TRIAGE',
          is_terminal: false,
          stage_sop_ref: 'impl:post_finalize_rework',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'pass1',
            'pass2',
            'pass3',
            'recheck',
          ],
        },
        {
          node_id: 'impl:post_finalize_rework:R4_ORIG_WORKER_FIX_AND_GATE',
          role: 'impl-lead',
          stage: 'impl:post_finalize_rework',
          substage: 'R4_ORIG_WORKER_FIX_AND_GATE',
          is_terminal: false,
          stage_sop_ref: 'impl:post_finalize_rework',
          allowed_review_scopes: [],
          allowed_passes: [],
        },
        {
          node_id: 'impl:post_finalize_rework:R5_REREVIEW_AND_BLIND',
          role: 'impl-lead',
          stage: 'impl:post_finalize_rework',
          substage: 'R5_REREVIEW_AND_BLIND',
          is_terminal: false,
          stage_sop_ref: 'impl:post_finalize_rework',
          allowed_review_scopes: [
            'dual_review',
          ],
          allowed_passes: [
            'recheck',
            'pass1',
            'pass2',
            'pass3',
          ],
        },
        {
          node_id: 'impl:post_finalize_rework:R6A_LESSON',
          role: 'impl-lead',
          stage: 'impl:post_finalize_rework',
          substage: 'R6A_LESSON',
          is_terminal: false,
          stage_sop_ref: 'impl:post_finalize_rework',
          allowed_review_scopes: [
            'lesson_challenger',
          ],
          allowed_passes: [
            'single',
          ],
        },
      ],
      transitions: [
        {
          edge_id: 'I0_to_I1',
          from_node_id: 'impl:startup_gate:I0',
          to_node_id: 'impl:stage_0_preflight:I1',
          to_stage: 'impl:stage_0_preflight',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I1_to_I2',
          from_node_id: 'impl:stage_0_preflight:I1',
          to_node_id: 'impl:milestone_a:I2_RESEARCH',
          to_stage: 'impl:milestone_a',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'task_contract.frozen.md',
              'manifest.json',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I2_to_I3',
          from_node_id: 'impl:milestone_a:I2_RESEARCH',
          to_node_id: 'impl:milestone_a:I3_REVIEW',
          to_stage: 'impl:milestone_a',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              '01_milestone_a_design.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'engineering_assumptions_register',
              'existing_test_review',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I3_to_I4',
          from_node_id: 'impl:milestone_a:I3_REVIEW',
          to_node_id: 'impl:milestone_b:I4_EXEC',
          to_stage: 'impl:milestone_b',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'I3_REVIEW',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I3_to_I3',
          from_node_id: 'impl:milestone_a:I3_REVIEW',
          to_node_id: 'impl:milestone_a:I3_REVIEW',
          to_stage: 'impl:milestone_a',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'I3_REVIEW',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I4_to_I5',
          from_node_id: 'impl:milestone_b:I4_EXEC',
          to_node_id: 'impl:stage_3:I5_DUAL_REVIEW',
          to_stage: 'impl:stage_3',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'manifest.json',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I5_to_I6',
          from_node_id: 'impl:stage_3:I5_DUAL_REVIEW',
          to_node_id: 'impl:stage_4_compare:I6_COMPARE',
          to_stage: 'impl:stage_4_compare',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'I5_DUAL_REVIEW',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                  'recheck',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
              'engineering_assumptions_register',
              'existing_test_review',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I5_to_I5',
          from_node_id: 'impl:stage_3:I5_DUAL_REVIEW',
          to_node_id: 'impl:stage_3:I5_DUAL_REVIEW',
          to_stage: 'impl:stage_3',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'I5_DUAL_REVIEW',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I6_to_I8',
          from_node_id: 'impl:stage_4_compare:I6_COMPARE',
          to_node_id: 'impl:stage_6_finalize:I8_LESSON',
          to_stage: 'impl:stage_6_finalize',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'stage_4_compare',
                substage: 'I6_COMPARE',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'stage_4_compare_decision_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I6_to_I7',
          from_node_id: 'impl:stage_4_compare:I6_COMPARE',
          to_node_id: 'impl:stage_5_rework:I7_REWORK',
          to_stage: 'impl:stage_5_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'stage_4_compare',
                substage: 'I6_COMPARE',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'stage_4_compare_decision_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I7_to_I8',
          from_node_id: 'impl:stage_5_rework:I7_REWORK',
          to_node_id: 'impl:stage_6_finalize:I8_LESSON',
          to_stage: 'impl:stage_6_finalize',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'I7_REWORK',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                  'recheck',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
              'engineering_assumptions_register',
              'existing_test_review',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I7_to_I7',
          from_node_id: 'impl:stage_5_rework:I7_REWORK',
          to_node_id: 'impl:stage_5_rework:I7_REWORK',
          to_stage: 'impl:stage_5_rework',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'I7_REWORK',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I8_to_I9',
          from_node_id: 'impl:stage_6_finalize:I8_LESSON',
          to_node_id: 'impl:stage_6_finalize:I9_FINALIZE',
          to_stage: 'impl:stage_6_finalize',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I9_to_I10',
          from_node_id: 'impl:stage_6_finalize:I9_FINALIZE',
          to_node_id: 'impl:finalized:I10',
          to_stage: 'impl:finalized',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              '06_finalize.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'gate_8_lesson_deliberation',
              'engineering_assumptions_register',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'I10_to_R1',
          from_node_id: 'impl:finalized:I10',
          to_node_id: 'impl:post_finalize_rework:R1_VERIFY_FEEDBACK',
          to_stage: 'impl:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R1_to_R2',
          from_node_id: 'impl:post_finalize_rework:R1_VERIFY_FEEDBACK',
          to_node_id: 'impl:post_finalize_rework:R2_INTERROGATE_ORIG_REVIEWERS',
          to_stage: 'impl:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R1_to_I10_FP',
          from_node_id: 'impl:post_finalize_rework:R1_VERIFY_FEEDBACK',
          to_node_id: 'impl:finalized:I10',
          to_stage: 'impl:finalized',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'gate_8_lesson_deliberation',
            ],
            allow_false_positive_close: true,
          },
        },
        {
          edge_id: 'R2_to_R3',
          from_node_id: 'impl:post_finalize_rework:R2_INTERROGATE_ORIG_REVIEWERS',
          to_node_id: 'impl:post_finalize_rework:R3_UPSTREAM_TRIAGE',
          to_stage: 'impl:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'rework_r2_interrogation_record',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R3_to_R4',
          from_node_id: 'impl:post_finalize_rework:R3_UPSTREAM_TRIAGE',
          to_node_id: 'impl:post_finalize_rework:R4_ORIG_WORKER_FIX_AND_GATE',
          to_stage: 'impl:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'rework_r3_route_decision',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R4_to_R5',
          from_node_id: 'impl:post_finalize_rework:R4_ORIG_WORKER_FIX_AND_GATE',
          to_node_id: 'impl:post_finalize_rework:R5_REREVIEW_AND_BLIND',
          to_stage: 'impl:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              'manifest.json',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R5_to_R6A',
          from_node_id: 'impl:post_finalize_rework:R5_REREVIEW_AND_BLIND',
          to_node_id: 'impl:post_finalize_rework:R6A_LESSON',
          to_stage: 'impl:post_finalize_rework',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'R5_REREVIEW_AND_BLIND',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                required_passes: [
                  'recheck',
                ],
                defect_convergence_passes: [],
                require_disjoint_reviewers_across_rounds: false,
              },
              {
                review_scope: 'dual_review',
                substage: 'R5_REREVIEW_AND_BLIND',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: true,
                waive_on: [
                  'terminal_round_recheck_closed',
                ],
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
              'engineering_assumptions_register',
              'existing_test_review',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R5_to_R4',
          from_node_id: 'impl:post_finalize_rework:R5_REREVIEW_AND_BLIND',
          to_node_id: 'impl:post_finalize_rework:R4_ORIG_WORKER_FIX_AND_GATE',
          to_stage: 'impl:post_finalize_rework',
          increments_round: true,
          max_rounds: 3,
          exit_gate: {
            required_artifacts: [],
            required_reviews: [
              {
                review_scope: 'dual_review',
                substage: 'R5_REREVIEW_AND_BLIND',
                min_independent_reviewers: 2,
                require_unseeded: true,
                require_pass_verdict: false,
                required_passes: [
                  'pass1',
                  'pass2',
                ],
                defect_convergence_passes: [
                  'pass3',
                ],
                require_disjoint_reviewers_across_rounds: true,
                alternative_pass_sets: [
                  [
                    'recheck',
                  ],
                ],
              },
            ],
            required_verifications: {
              require_fresh_fingerprint: false,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'cross_round_reviewer_disjoint',
            ],
            allow_false_positive_close: false,
          },
        },
        {
          edge_id: 'R6A_to_I10',
          from_node_id: 'impl:post_finalize_rework:R6A_LESSON',
          to_node_id: 'impl:finalized:I10',
          to_stage: 'impl:finalized',
          increments_round: false,
          max_rounds: null,
          exit_gate: {
            required_artifacts: [
              '07_post_finalize_rework_r*.md',
            ],
            required_reviews: [],
            required_verifications: {
              require_fresh_fingerprint: true,
            },
            require_no_active_halt: true,
            custom_validators: [
              'manifest_owner_match',
              'gate_8_lesson_deliberation',
              'engineering_assumptions_register',
            ],
            allow_false_positive_close: false,
          },
        },
      ],
    },
  },
}

/**
 * Look up a workflow node by its unique `node_id` across all roles.
 * @param nodeId - exact workflow node identifier.
 * @returns matching node definition, or `undefined` if unknown.
 */
export function findWorkflowNode(nodeId: string): WorkflowStateNode | undefined {
  for (const roleGraph of Object.values(WORKFLOW_STATE_GRAPH.roles)) {
    const hit = roleGraph.nodes.find(node => node.node_id === nodeId)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * Find a directed transition edge between two workflow nodes.
 * @param fromNodeId - current node identifier.
 * @param toNodeId - requested target node identifier.
 * @returns matching transition edge, or `undefined` when no edge exists.
 */
export function findWorkflowTransition(fromNodeId: string, toNodeId: string): WorkflowStateTransition | undefined {
  for (const roleGraph of Object.values(WORKFLOW_STATE_GRAPH.roles)) {
    const hit = roleGraph.transitions.find(
      edge => edge.from_node_id === fromNodeId && edge.to_node_id === toNodeId,
    )
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * List all outgoing directed transition edges from a given workflow node.
 * @param fromNodeId - source workflow node identifier.
 * @returns all outgoing transition edges from `fromNodeId`.
 */
export function findOutgoingTransitions(fromNodeId: string): readonly WorkflowStateTransition[] {
  for (const roleGraph of Object.values(WORKFLOW_STATE_GRAPH.roles)) {
    const matches = roleGraph.transitions.filter(edge => edge.from_node_id === fromNodeId)
    if (matches.length > 0) return matches
  }
  return []
}
