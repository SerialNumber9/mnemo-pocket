import React, { useState } from 'react';
import { StatusBar, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { DemoModeBanner } from './src/ui/components/DemoModeBanner';
import { AppProvider } from './src/ui/context/AppContext';
import { ChatScreen } from './src/ui/screens/ChatScreen';
import { MemoryInspectorScreen } from './src/ui/screens/MemoryInspectorScreen';
import { ModelHubScreen } from './src/ui/screens/ModelHubScreen';

type Tab = 'chat' | 'memory' | 'models';
const TABS: { key: Tab; label: string }[] = [
  { key: 'chat', label: '对话' },
  { key: 'memory', label: '记忆' },
  { key: 'models', label: '模型' },
];

function App() {
  const [tab, setTab] = useState<Tab>('chat');
  return (
    <SafeAreaProvider>
      <AppProvider>
        <StatusBar barStyle="light-content" />
        <SafeAreaView style={styles.root}>
          <View style={styles.body}>
            {/* Mounted across tab switches so the banner's session dismissal
                survives leaving and re-entering the chat tab. */}
            <DemoModeBanner active={tab === 'chat'} onGoToModels={() => setTab('models')} />
            {tab === 'chat' && <ChatScreen />}
            {tab === 'memory' && <MemoryInspectorScreen />}
            {tab === 'models' && <ModelHubScreen />}
          </View>
          <View style={styles.tabs}>
            {TABS.map(t => (
              <TouchableOpacity key={t.key} style={styles.tab} onPress={() => setTab(t.key)}>
                <Text style={[styles.tabText, tab === t.key && styles.tabActive]}>{t.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </SafeAreaView>
      </AppProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#111318' },
  body: { flex: 1 },
  tabs: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#333' },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 12 },
  tabText: { color: '#888', fontSize: 15 },
  tabActive: { color: '#e8c3ff', fontWeight: '600' },
});

export default App;
