import 'package:flutter/material.dart';

import 'screens/home_screen.dart';
import 'theme/statusdrop_theme.dart';
import 'widgets/ad_gate.dart';
import 'widgets/max_update_gate.dart';
import 'widgets/update_gate.dart';

class StatusDropApp extends StatelessWidget {
  const StatusDropApp({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'StatusDrop',
    debugShowCheckedModeBanner: false,
    theme: StatusDropTheme.light,
    darkTheme: StatusDropTheme.dark,
    themeMode: ThemeMode.system,
    // Above the Navigator, so these screens also cover pushed screens:
    // the update screens (Google Play in the Play build, the website's
    // version file in MAX) and MAX's ad page. Updating needs no ad.
    builder: (context, child) => UpdateGate(
      child: MaxUpdateGate(child: AdGate(child: child ?? const SizedBox())),
    ),
    home: const HomeScreen(),
  );
}
