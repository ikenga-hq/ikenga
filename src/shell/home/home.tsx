// Home, at `/` and `/project/dashboard`: what needs you, then what is going on
// (`today.tsx`), or the widget canvas for someone who arranged one.

import { useHomeView } from './home-view';
import { Today } from './today';
import { WidgetCanvas } from './widget-canvas';

export function Home() {
	const view = useHomeView((s) => s.view);
	const visiting = useHomeView((s) => s.visiting);
	return view === 'widgets' || visiting ? <WidgetCanvas visiting={visiting} /> : <Today />;
}
