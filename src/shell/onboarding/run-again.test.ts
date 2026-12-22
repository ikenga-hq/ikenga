import { beforeEach, expect, it, vi } from 'vitest';
import { useShellStore } from '@/lib/shell/shell-store';

const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/lib/transport/dialog-shim', () => ({ confirm }));

import { runSetupAgain } from './run-again';

const onboarding = () => useShellStore.getState().onboarding;

beforeEach(() => {
	useShellStore.getState().setSelectedAgentId('codex');
	useShellStore.getState().finishOnboarding();
});

it('opens first run and keeps what was set up, so closing the app doesn’t bring it back', async () => {
	confirm.mockResolvedValue(true);
	const go = vi.fn();
	expect(await runSetupAgain(go)).toBe(true);
	expect(go).toHaveBeenCalledTimes(1);
	expect(onboarding().mode).toBe('edit');
	expect(onboarding().completedAt).not.toBeNull();
	expect(onboarding().selectedAgentId).toBe('codex');
});

it('cancel changes nothing', async () => {
	confirm.mockResolvedValue(false);
	const go = vi.fn();
	expect(await runSetupAgain(go)).toBe(false);
	expect(go).not.toHaveBeenCalled();
	expect(onboarding().mode).toBe('first_run');
});
