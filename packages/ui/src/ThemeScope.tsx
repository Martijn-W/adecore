import { useRender } from '@base-ui/react/use-render';
import { cloneElement, type ReactElement } from 'react';
import { ThemeScopeContext, type ThemeSide } from './theme-scope.ts';

export type ThemeScopeProps = useRender.ComponentProps<'div'> & {
    /* The side everything inside draws in, whatever the window is in. */
    theme: ThemeSide;
};

/*
 * A subtree in one side of the theme. `data-theme` switches the tokens and the `dark:` variant for the CSS;
 * the context tells what draws in script, such as highlighted code or a diagram, which side it stands in.
 */
export function ThemeScope({ theme, render, ref, ...props }: ThemeScopeProps) {
    const element = useRender({ render, ref, defaultTagName: 'div', props }) as ReactElement<Record<string, unknown>>;

    // Set after the merge, since the props of a `render` element win over these: the CSS and the context must tell the same side.
    return <ThemeScopeContext value={theme}>{cloneElement(element, { 'data-theme': theme })}</ThemeScopeContext>;
}
