import { Button, ThemeScope, useThemeScope } from '@adecore/ui';

function SideLabel() {
    const side = useThemeScope();

    return <span className="text-sm text-text-muted">{side === null ? 'The window theme' : `Drawn ${side}`}</span>;
}

export default function ThemeScopeDemo() {
    return (
        <div className="grid w-full max-w-md grid-cols-2 gap-3">
            {(['light', 'dark'] as const).map((side) => (
                <ThemeScope key={side} theme={side} className="flex flex-col items-start gap-3 rounded-lg border border-border bg-surface p-4 text-text">
                    <SideLabel />
                    <Button variant="primary">Save</Button>
                </ThemeScope>
            ))}
        </div>
    );
}
