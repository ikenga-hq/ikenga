import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { TodosPage } from '@/shell/todos/todos-page';

function TodosRoute() {
	const { todo } = Route.useSearch();
	return <TodosPage first={todo} />;
}

export const Route = createFileRoute('/todos')({
	component: TodosRoute,
	// `?todo=<id>`: open on that one. Ids are UUIDs, never numbers.
	validateSearch: z.object({ todo: z.string().optional().catch(undefined) }),
});
