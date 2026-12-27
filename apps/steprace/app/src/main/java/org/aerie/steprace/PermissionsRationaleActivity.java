package org.aerie.steprace;

import android.app.Activity;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Privacy rationale shown from the Health Connect permission screen
 * ("privacy policy" link) and from the system permission-usage UI.
 */
public class PermissionsRationaleActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Ui.COLOR_BG);
        scroll.setFillViewport(true);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(column, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText(R.string.rationale_title);
        title.setTextColor(Ui.COLOR_TEXT);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        column.addView(title);

        TextView body = new TextView(this);
        body.setText(R.string.rationale_body);
        body.setTextColor(Ui.COLOR_TEXT);
        body.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        body.setPadding(0, Ui.dp(this, 16), 0, 0);
        column.addView(body);

        TextView details = new TextView(this);
        details.setText(R.string.rationale_details);
        details.setTextColor(Ui.COLOR_TEXT_DIM);
        details.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        details.setPadding(0, Ui.dp(this, 12), 0, Ui.dp(this, 24));
        column.addView(details);

        Button close = new Button(this);
        close.setText(R.string.rationale_close);
        close.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                finish();
            }
        });
        column.addView(close, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        setContentView(scroll);
        Ui.applySafeInsets(scroll, false, Ui.dp(this, 24));
    }
}
