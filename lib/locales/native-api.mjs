const messages = [
  'Upstream version (notice only)',
  'Sync upstream in your GitHub fork, wait for the compatible Action release, then update below.',
  'Check upstream',
  'Upstream is up to date.',
  'Upstream rate limited; retry later.',
  'No upstream release available.',
];
const values = {
  fr: ['Version amont (notification uniquement)', 'Synchronisez votre fork GitHub, attendez la version compatible construite par Actions, puis mettez à jour ci-dessous.', 'Vérifier la version amont', 'La version amont est à jour.', 'Limite de requêtes atteinte ; réessayez plus tard.', 'Aucune version amont disponible.'],
  ja: ['上流バージョン（通知のみ）', 'GitHub の fork を上流と同期し、Actions の互換ビルド完了後に以下から更新してください。', '上流の更新を確認', '上流の最新版です。', '上流のリクエスト上限です。後で再試行してください。', '利用できる上流リリースはありません。'],
  ko: ['업스트림 버전 (알림만)', 'GitHub 포크를 동기화하고 Actions 호환 빌드가 완료되면 아래에서 업데이트하세요.', '업스트림 업데이트 확인', '최신 업스트림 버전입니다.', '요청 한도에 도달했습니다. 나중에 다시 시도하세요.', '사용 가능한 업스트림 릴리스가 없습니다.'],
  de: ['Upstream-Version (nur Hinweis)', 'Synchronisieren Sie Ihren GitHub-Fork, warten Sie auf den kompatiblen Actions-Build und aktualisieren Sie dann unten.', 'Upstream prüfen', 'Upstream ist aktuell.', 'Upstream-Anfragelimit erreicht; später erneut versuchen.', 'Keine Upstream-Version verfügbar.'],
  es: ['Versión original (solo aviso)', 'Sincroniza tu fork de GitHub, espera la versión compatible de Actions y actualiza abajo.', 'Buscar actualización original', 'La versión original está actualizada.', 'Límite de solicitudes alcanzado; inténtalo más tarde.', 'No hay una versión original disponible.'],
  ru: ['Версия upstream (только уведомление)', 'Синхронизируйте свой форк GitHub, дождитесь совместимой сборки Actions и обновите ниже.', 'Проверить upstream', 'Установлена актуальная версия upstream.', 'Достигнут лимит запросов; повторите позже.', 'Доступных релизов upstream нет.'],
  vi: ['Phiên bản nguồn (chỉ thông báo)', 'Đồng bộ fork GitHub, đợi Actions tạo bản tương thích rồi cập nhật bên dưới.', 'Kiểm tra nguồn', 'Đã cập nhật phiên bản nguồn.', 'Đã đạt giới hạn yêu cầu; thử lại sau.', 'Chưa có bản phát hành nguồn.'],
  'pt-BR': ['Versão upstream (somente aviso)', 'Sincronize seu fork no GitHub, aguarde a versão compatível do Actions e atualize abaixo.', 'Verificar upstream', 'A versão upstream está atualizada.', 'Limite de solicitações atingido; tente mais tarde.', 'Nenhuma versão upstream disponível.'],
  tr: ['Üst kaynak sürümü (yalnızca bildirim)', 'GitHub çatallanmanızı eşitleyin, uyumlu Actions derlemesini bekleyin ve aşağıdan güncelleyin.', 'Üst kaynağı denetle', 'Üst kaynak güncel.', 'İstek sınırına ulaşıldı; daha sonra deneyin.', 'Kullanılabilir üst kaynak sürümü yok.'],
  th: ['เวอร์ชันต้นทาง (แจ้งเตือนเท่านั้น)', 'ซิงค์ fork บน GitHub รอ Actions สร้างรุ่นที่เข้ากันได้ แล้วอัปเดตด้านล่าง', 'ตรวจสอบต้นทาง', 'ต้นทางเป็นเวอร์ชันล่าสุดแล้ว', 'คำขอเกินขีดจำกัด โปรดลองภายหลัง', 'ไม่มีรุ่นต้นทางที่พร้อมใช้งาน'],
};
export function nativeApiMessages(language) { return Object.fromEntries(messages.map((key, i) => [key, values[language]?.[i] ?? key])); }
