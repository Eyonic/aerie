package org.aerie.steprace;

/** Process-wide "is the StepRace screen visible" flag (same process as the job). */
final class AppState {
    private static volatile boolean foreground;

    private AppState() { }

    static boolean isForeground() {
        return foreground;
    }

    static void setForeground(boolean visible) {
        foreground = visible;
    }
}
