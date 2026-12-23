import { createContext, useContext, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import type { SettingsScopeId } from '@/shell/settings/nav';
import { SettingsRow } from '@/shell/settings/section';
import {
	readSettingsFile,
	watchSettings,
	writeSettingsField,
	type SettingsFileResult,
} from '@/lib/settings/client';
import type { SettingsField, SettingsWriteOptions } from '@/lib/settings/types';

export interface SettingsSectionContextValue {
	scope: SettingsScopeId;
	setScope: (scope: SettingsScopeId) => void;
	projectId: string | null;
	projectRoot: string | null;
	/** The open project has a folder, so settings can be kept in it. */
	projectAvailable: boolean;
	result: SettingsFileResult | undefined;
	overrides: ReadonlySet<string>;
	isLoading: boolean;
	refresh: () => void;
}

const SettingsSectionContext = createContext<SettingsSectionContextValue | null>(null);

export const SettingsSectionProvider = SettingsSectionContext.Provider;

export function useSettingsSection(): SettingsSectionContextValue {
	const value = useContext(SettingsSectionContext);
	if (!value) {
		throw new Error('useSettingsSection must be used inside the settings shell');
	}
	return value;
}

export function useSettingsDocument(scope: SettingsScopeId, projectId: string | null) {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: ['settings', 'file', scope, projectId],
		queryFn: () => readSettingsFile({ scope, projectId }),
		staleTime: 15_000,
	});
	void watchSettings(() => {
		queryClient.invalidateQueries({ queryKey: ['settings', 'file'] });
	});
	return {
		result: query.data,
		isLoading: query.isLoading,
		refresh: () => queryClient.invalidateQueries({ queryKey: ['settings', 'file'] }),
	};
}

export function useRevertOverride() {
	const { projectId, refresh } = useSettingsSection();
	return useMutation({
		mutationFn: async (field: string) => {
			if (!projectId) return;
			// `value` is ignored by the backend when `remove` is true (settings_kv
			// write_field short-circuits on delete before touching it); the field
			// key here is a runtime-validated dotted path, not a literal, so it
			// can't be narrowed to the exact SettingsFieldValueMap member.
			await writeSettingsField({
				scope: 'project',
				field: field as SettingsField,
				value: null,
				remove: true,
				projectId,
			} as SettingsWriteOptions);
		},
		onSuccess: () => refresh(),
	});
}

interface SettingsFieldRowProps {
	field: string | null;
	/** Where a search result lands, when that isn't `field`. */
	anchor?: string;
	label: string;
	desc?: ReactNode;
	stacked?: boolean;
	children: ReactNode;
	className?: string;
}

export function SettingsFieldRow({
	field,
	anchor,
	label,
	desc,
	stacked,
	children,
	className,
}: SettingsFieldRowProps) {
	const { scope, overrides } = useSettingsSection();
	const revert = useRevertOverride();
	const isOverride = field !== null && scope === 'project' && overrides.has(field);
	return (
		<SettingsRow
			anchor={anchor ?? field ?? undefined}
			label={label}
			stacked={stacked}
			className={className}
			desc={
				<>
					{desc}
					{isOverride && (
						<span className="flex flex-wrap items-center gap-x-2 pt-1 text-foreground">
							Only this project uses this.
							<Button
								variant="link"
								size="sm"
								className="h-auto p-0 text-xs text-foreground underline"
								onClick={() => revert.mutate(field)}
								disabled={revert.isPending}
								aria-label={`Use your own setting for ${label} here too`}
							>
								Use your own setting here too
							</Button>
						</span>
					)}
				</>
			}
		>
			{children}
		</SettingsRow>
	);
}
