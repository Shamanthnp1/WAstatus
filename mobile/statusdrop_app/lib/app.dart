import 'package:flutter/material.dart';

import 'screens/home_screen.dart';
import 'theme/statusdrop_theme.dart';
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
    // Above the Navigator, so the update screen also covers pushed screens.
    builder: (context, child) => UpdateGate(child: child ?? const SizedBox()),
    home: const HomeScreen(),
  );
}
