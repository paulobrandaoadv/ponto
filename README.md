# Anbelo Ponto

Sistema de controle de ponto para a Anbelo, baseado em Next.js + Supabase.

## Requisitos

- Node.js 20+
- npm ou pnpm
- Conta no Supabase

## Instalação

1. Copie .env.example para .env.local
2. Configure as variáveis do Supabase
3. Instale as dependências

```bash
npm install
```

4. Inicie o ambiente

```bash
npm run dev
```

## Estrutura principal

- app/: páginas do Next.js
- components/: componentes visuais
- lib/: clientes e utilitários
- supabase/schema.sql: esquema do banco

## Variáveis de ambiente

```env
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
SUPABASE_SERVICE_ROLE_KEY=your-service-role-secret
NEXT_PUBLIC_SITE_URL=http://localhost:3000
FACE_TEMPLATE_ENCRYPTION_KEY=replace-with-64-hexadecimal-characters
```

> Em projetos mais recentes do Supabase, a chave pública pode aparecer como `publishable key`. O app aceita tanto `NEXT_PUBLIC_SUPABASE_ANON_KEY` quanto `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`.

Gere `FACE_TEMPLATE_ENCRYPTION_KEY` com um gerador criptograficamente seguro. No PowerShell, execute:

```powershell
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
[BitConverter]::ToString($bytes).Replace('-', '').ToLower()
$rng.Dispose()
```

Copie o resultado para `.env.local` e para as variáveis **Secret** do Vercel. A chave deve ter exatamente 64 caracteres hexadecimais, não pode ter o prefixo `NEXT_PUBLIC_` e não deve ser compartilhada ou versionada. A perda da chave torna os cadastros faciais existentes ilegíveis; ao trocar a chave, remova e recadastre os rostos.

## Configuração do banco

No Supabase, abra **SQL Editor → New query** e execute primeiro `supabase/schema.sql`.
Em seguida, execute `supabase/secure_rls.sql` para instalar as políticas de acesso por empresa, as funções de marcação/revisão e a criação segura de funcionários com conta vinculada.
Se já executou `secure_rls.sql` antes, execute-o novamente após atualizar o arquivo para instalar as funções atualizadas de reconhecimento facial e exclusão definitiva de funcionários. Esta versão também remove as tabelas e funções de passkey; o cadastro facial por câmera continua disponível.

Para atualizar um banco já configurado para a modalidade diarista, execute `supabase/diaristas.sql` no SQL Editor antes de publicar a nova versão da aplicação. Esse script preserva a função anterior de cadastro e acrescenta a versão que recebe a modalidade.

Para permitir jornadas de mensalistas através da meia-noite, execute `supabase/jornadas_noturnas.sql` no SQL Editor imediatamente antes de publicar a versão correspondente da aplicação. A alteração muda a sequência de marcações de todos os funcionários.

Para habilitar jornadas contínuas, intervalos opcionais/múltiplos e alertas, execute `supabase/continuous_work_sessions.sql` **somente em um projeto Supabase de testes** antes de testar esta versão. A migration cria `work_sessions` e `attendance_alerts`, associa os registros históricos que formam sequências válidas sem alterar as marcações originais e substitui a função de registro. Ela não deve ser executada em produção sem validação e autorização explícita. Os alertas de 10, 12 e 18 horas são operacionais; seus padrões podem ser ajustados em `attendance_alert_settings`. Intervalos curtos são comparados ao intervalo da escala cadastrada, não a um limite legal.

Para impedir novas entradas próprias enquanto houver jornada aberta, marcações próprias do mesmo tipo em sequência e marcações diferentes de entrada após uma saída definitiva, aplique `supabase/block_duplicate_employee_entry.sql` após a migration de jornadas contínuas, primeiro em um banco de testes. A marcação facial oferece apenas entrada após uma saída definitiva. As regras também se aplicam às demais marcações próprias; registros existentes e marcações manuais do administrador permanecem inalterados. Vários intervalos são permitidos quando há retorno entre eles; outras inconsistências continuam sendo sinalizadas para revisão. Bloqueios de marcação devem ser avaliados quanto ao registro fiel da jornada e à legislação aplicável.

Para reconciliar marcações manuais lançadas fora de ordem, aplique `supabase/reconcile_late_attendance.sql` após as migrations de jornadas contínuas e bloqueio de entrada, primeiro em um banco de testes. Faça backup e valide antes de aplicar em produção. A alteração não corrige automaticamente registros antigos; age em novos lançamentos manuais.

Para permitir que o funcionário inicie uma nova jornada quando esqueceu o retorno do intervalo ou a saída definitiva da anterior, aplique `supabase/restart_incomplete_shift.sql` em banco de testes após `continuous_work_sessions.sql`, `block_duplicate_employee_entry.sql`, `reconcile_late_attendance.sql` e `daily_alert_resolution.sql`. A migration exige confirmação explícita do funcionário, mantém a jornada anterior como `needs_review` sem inventar horários, cria uma nova jornada aberta e registra o limite persistido na nova entrada. Correções retroativas da jornada antiga são limitadas pelo início da nova jornada; rejeições podem devolver a anterior a `needs_review`. Faça backup e teste em ambiente isolado antes de produção. Esta migration não é aplicada automaticamente nem publica a versão do site.

Para aceitar uma nova entrada lançada em outra data local quando a jornada anterior continua aberta, aplique `supabase/new_day_attendance.sql` após `restart_incomplete_shift.sql`, primeiro em banco de testes. A nova entrada será ligada a outra jornada; a anterior ficará `needs_review` e receberá um alerta para o administrador. No autoatendimento, a nova jornada só é iniciada quando o funcionário escolhe essa opção; saídas e intervalos continuam vinculados à jornada original, mesmo após a meia-noite, e os relatórios mantêm a data da entrada como referência. Jornadas cadastradas como noturnas não são separadas automaticamente. O script não altera marcações históricas; faça backup, valide os fluxos e aplique no banco antes de publicar a versão correspondente.

Para habilitar recibos e vales, aplique `supabase/employee_receipts.sql` após `secure_rls.sql`, primeiro em um banco de testes. Faça backup e valide as permissões e o fluxo antes de aplicar em produção; a aplicação atualizada depende dessa tabela para o relatório individual de administradores. A migration não foi aplicada automaticamente.

Para habilitar observações opcionais nos recibos, aplique `supabase/employee_receipt_notes.sql` após `employee_receipts.sql`, primeiro em um banco de testes. A aplicação atualizada precisa dessa migration para emitir recibos; a função antiga permanece disponível para a versão anterior do sistema. Recibos já emitidos não são alterados.

O perfil autenticado precisa ter `company_id` preenchido e `role` igual a `admin` ou `gestor` para usar o painel.
O navegador usa a chave pública (anon/publishable) com a sessão do usuário e as políticas RLS. O endpoint de login por nome precisa da chave `service_role` exclusivamente no servidor para resolver o nome para o usuário Auth; a chave nunca é enviada ao navegador.
Configure `SUPABASE_SERVICE_ROLE_KEY` em `.env.local` e no ambiente privado de produção. Nunca use o prefixo `NEXT_PUBLIC_` nessa variável, não a compartilhe e não a coloque no código cliente.

## Funcionalidades conectadas

- Login e sessão via Supabase Auth
- Listagem e cadastro de funcionários em `employees`
- Código sequencial automático e único para cada funcionário
- Criação/consulta de departamentos em `departments`
- Registro e consulta de marcações em `attendance_records`
- Revisão de marcações pendentes com filtro por funcionário e auditoria
- Consulta de marcações por período e funcionário, com exportação CSV
- Arquivamento/restauração de funcionários sem apagar o histórico de ponto
- Exclusão definitiva de funcionário, conta vinculada e marcações associadas
- Captura GPS pontual durante a marcação própria do funcionário
- Login facial com escolha explícita da marcação, até três tentativas e fallback para senha
- Jornadas contínuas, intervalos opcionais/múltiplos e alertas operacionais auditáveis (após a migration correspondente)
- Cadastro e remoção de modelos faciais por administradores/gestores
- Marcação própria autenticada e marcação manual
- Isolamento por empresa e autorização por função via RLS

No dashboard, os cartões **Colaboradores**, **Presentes hoje**, **Atrasos** e **Faltas** mostram os nomes ao serem selecionados. Presenças e atrasos consideram a primeira entrada não rejeitada de cada colaborador no dia, inclusive se estiver pendente; atrasos são comparados ao início da jornada cadastrada. Jornadas sem horário fixo não são classificadas como atraso. O cartão de faltas relaciona colaboradores não arquivados sem entrada válida hoje; isso não confirma uma falta, pois não verifica jornadas, férias, licenças ou justificativas.

## Acesso do funcionário

Ao cadastrar um funcionário em **Funcionários**, informe o e-mail e a senha inicial. O sistema cria a conta no Supabase Auth, cadastra o funcionário, cria o perfil `funcionario`, atribui um código de registro `ANB-000001` e vincula tudo automaticamente. O código é sequencial e único no sistema. O e-mail é necessário internamente para a conta Supabase; o funcionário entra usando o nome cadastrado e a senha. Entregue a senha inicial ao funcionário de forma privada.

O campo CPF acrescenta pontos e traço durante a digitação. CPFs já cadastrados com 11 dígitos também são exibidos formatados, sem alterar automaticamente os valores no banco. Cadastros antigos incompletos permanecem como foram informados.

Administradores ativos podem cadastrar outros administradores pelo item **Administradores** no painel. Cada novo administrador recebe acesso completo somente à empresa do administrador que o cadastrou. Gestores não podem criar contas administrativas. A senha inicial deve ser entregue em particular; o novo administrador pode entrar com seu e-mail e senha.

Na mesma tela, administradores ativos podem listar os administradores da empresa, alterar o nome ou redefinir a própria senha e a de outro administrador ativo. Cada alteração exige a senha atual de quem executa a operação e é registrada na auditoria, sem armazenar senhas. A nova senha deve ser entregue em particular; o e-mail de acesso não é alterado por essa tela.

Cadastros antigos sem conta podem continuar usando **Vincular login** após criar sua conta em **Authentication → Users**. O funcionário verá apenas **Meu ponto**. A função `record_own_attendance` registra o horário do servidor e não aceita horário enviado pelo navegador. Na versão com a migration de jornadas contínuas, o funcionário escolhe entre iniciar/retomar o intervalo ou encerrar a jornada; jornadas podem cruzar a meia-noite e não são encerradas automaticamente. Marcações rejeitadas aparecem no histórico, mas não avançam a sequência; o funcionário pode refazer aquela etapa.

Em **Revisar marcações**, são exibidas inicialmente as pendências do mês atual, no horário de Mato Grosso do Sul. Para consultar outro mês, selecione-o no filtro de mês ou escolha uma data; o contador no menu inclui todas as pendências. Gestores e administradores podem marcar as caixas das marcações desejadas e confirmar apenas as selecionadas, ou confirmar todas as pendentes exibidas. Os filtros por funcionário, mês e data são respeitados e, ao alterá-los, a seleção é limpa. Após confirmação, cada marcação é revisada e auditada individualmente; mantenha a página aberta até o fim. Se ocorrer um erro, o processamento é interrompido; atualize a página e confira os registros antes de tentar novamente. Marcações novas não exibidas não são incluídas.

A identificação facial na tela de entrada inicia automaticamente quando a câmera e os modelos estiverem prontos. Sem rosto, com vários rostos ou qualidade insuficiente, a câmera orienta o posicionamento e tenta novamente; essas verificações locais não contam como tentativas de reconhecimento. Após três rostos não reconhecidos ou erro de serviço/modelo, use o acesso por senha. O funcionário ainda precisa escolher explicitamente a marcação; a leitura não registra ponto sozinha. Após uma marcação bem-sucedida, clique em **Iniciar próxima leitura** para evitar reconhecer novamente quem acabou de bater o ponto. O cadastro facial feito por administrador continua exigindo o botão de salvar.

Na leitura automática, o contorno fica vermelho enquanto busca uma imagem adequada e verde enquanto verifica a identidade de um rosto detectado. O verde não confirma identidade, enquadramento exato no oval nem registro de ponto; siga também as orientações em texto.

As marcações, consultas, relatórios e horas extras usam o fuso de Mato Grosso do Sul (`America/Campo_Grande`), independentemente do fuso configurado no aparelho. A marcação própria usa o horário do servidor; os horários digitados pelo administrador são interpretados nesse mesmo fuso. A mudança não altera automaticamente registros antigos.

No perfil do mensalista, as horas extras são apuradas por mês trabalhado, considerando jornadas completas pela data de entrada, inclusive jornadas terminadas no mês seguinte. O mês atual é selecionado automaticamente; o funcionário pode selecionar meses anteriores para consultar o histórico, sem apagar marcações. Uma revisão posterior de marcação pode recalcular o total daquele mês. Em dias úteis, desconta-se o intervalo registrado e a duração da jornada normal do tempo trabalhado em cada jornada. Para jornada flexível, usam-se 9 horas como referência. No domingo ou no sábado de quem não trabalha nesse dia, todo o tempo trabalhado é extra; no sábado de quem trabalha até 12h, conta-se apenas o trabalho após as 12h. Aplica-se a regra do dia da entrada a toda a jornada. O cálculo inclui marcações pendentes e desconsidera rejeitadas. O tempo trabalhado e as horas extras são distribuídos pelas datas locais em que ocorreram; jornadas incompletas não entram no total até serem concluídas.

Na modalidade **Diarista**, o perfil mostra o total de horas trabalhadas no histórico, descontando os intervalos. O cálculo soma jornadas completas, com ou sem intervalo e com qualquer quantidade de intervalos. Marcações pendentes são incluídas; rejeitadas são desconsideradas. Jornadas incompletas ou inconsistentes não são somadas até serem concluídas/revisadas. O tempo é distribuído pelas datas locais de trabalho.

O diarista pode consultar as horas trabalhadas entre duas datas inclusivas ou voltar a ver todo o histórico. O filtro usa as datas locais em que as horas foram trabalhadas, inclusive para jornadas que cruzam a meia-noite; jornadas abertas ainda não são somadas. A consulta não apaga dados, não registra pagamento nem fecha a quinzena. O relatório administrativo individual agrupa jornadas pela data de entrada, portanto um período que corta uma jornada pode apresentar resultado diferente.

Em **Meu ponto**, o diarista pode informar seu valor-hora para estimar o valor das horas exibidas, no período selecionado ou em todo o histórico. O valor informado não é salvo e deve ser digitado novamente ao abrir a página. A estimativa inclui horas pendentes, não desconta vales ou pagamentos, não calcula adicionais ou encargos e não registra nem confirma pagamento.

Nos relatórios de administradores e gestores, a consulta por período mostra o total de horas extras, os totais por funcionário e por data trabalhada, e quanto depende de marcações pendentes. Utiliza as mesmas regras dos perfis para mensalistas e diaristas, inclusive jornadas encerradas depois do período consultado. A exportação CSV existente contém as marcações do período.

Administradores também veem um quadro de marcações por jornada, com entrada, intervalos, retornos, saída definitiva e horas trabalhadas. A linha usa a data da entrada; horários em outro dia exibem a data real. O total ao final é separado por funcionário e soma as jornadas encerradas iniciadas no período, inclusive se terminarem depois da data final; intervalos são descontados, jornadas abertas não são somadas e pendências são incluídas e identificadas. Jornadas incompletas e múltiplos intervalos são exibidos, inconsistências são listadas para revisão e marcações rejeitadas permanecem no extrato detalhado. O botão **Imprimir quadro / salvar como PDF** imprime somente esse quadro e as inconsistências listadas, com o período consultado. Na exportação CSV, administradores podem escolher entre a consulta completa e o quadro por dia; o CSV por dia inclui as inconsistências identificadas e não inclui marcações rejeitadas. O quadro e o CSV não substituem os arquivos fiscais ou o espelho de ponto exigidos pela legislação.

Ao consultar **Todos os funcionários**, o botão **Imprimir um quadro por funcionário / salvar em PDF** reúne os quadros em um único documento, começando cada funcionário em uma nova página. Inclui todos os funcionários cadastrados, inclusive arquivados e aqueles sem jornadas no período; jornadas e inconsistências aparecem somente no quadro do respectivo funcionário. Um quadro longo pode ocupar mais de uma página, sem cortar registros.

Ao salvar o quadro como PDF de um funcionário, o título sugerido usa o nome do funcionário e o mês e ano consultados. No documento conjunto, usa **Relatório de** seguido do mês e ano, como **Relatório de dezembro 2026**. Para períodos que abrangem mais de um mês, o título inclui as datas inicial e final. A sugestão de nome depende do navegador e pode ser alterada ao salvar.

Após consultar um período e selecionar um único funcionário, administradores podem informar um valor-hora e imprimir/salvar um demonstrativo individual em PDF pelo navegador. Para diaristas, o valor é calculado sobre todas as horas de jornadas completas; para mensalistas, somente sobre as horas extras apuradas pelas regras do sistema. O valor-hora é usado apenas no relatório e não é salvo no cadastro. Marcações pendentes são incluídas e identificadas; rejeitadas e jornadas incompletas não entram no total. O demonstrativo não calcula adicionais salariais, DSR ou encargos e não substitui o processamento da folha.

Em **Recibos e vales**, administradores ativos registram adiantamentos ou pagamentos com data, local, valor e observação opcional, e podem imprimir para assinatura. A observação é salva no histórico e exibida no documento. A emissão não comprova pagamento ou recebimento. O histórico permite filtrar por funcionário e data e mostra separadamente os totais de recibos ativos de pagamento e de vale nos resultados exibidos; recibos cancelados não entram nos totais. Cancelamentos exigem motivo e permanecem registrados. Nome, CPF e empregador são preservados como constavam na emissão, inclusive após exclusão do funcionário; isso mantém o histórico financeiro separado das marcações apagadas. Avalie suas obrigações de retenção e privacidade.

Ao selecionar **Ver** no histórico, a página navega até o recibo escolhido, inclusive quando ele está cancelado.

O relatório individual lista recibos ativos pela data do recibo no período consultado. Os vales são abatidos apenas em uma simulação sobre o valor de horas calculado, não sobre o salário ou a folha completa; se superarem esse valor, são mostrados separadamente, sem saldo. Pagamentos são informativos e não são abatidos. Gerar o relatório não cria fechamento nem marca vales como descontados: uma nova consulta pode incluí-los novamente. Consulte o período de novo após emitir ou cancelar recibos.

Para habilitar o acerto individual de horas, aplique `supabase/hour_settlements.sql` após `secure_rls.sql` e as migrations de jornadas, primeiro em um banco de testes. Em **Relatórios**, o administrador pode selecionar um funcionário e período e marcar integralmente como acertadas as horas trabalhadas de diaristas ou horas extras de mensalistas. O histórico de marcações permanece intacto; o saldo considera jornadas pela data de entrada e inclui marcações pendentes. Não são permitidos acertos ativos com períodos sobrepostos. Acertos podem ser cancelados com motivo e ficam auditados. Se as marcações ou os dados de jornada mudarem, o saldo fica indisponível até a revisão do acerto; confira e, se necessário, cancele-o antes de registrar outro. O demonstrativo de pagamento continua exibindo as horas históricas e não comprova pagamento.

Para mostrar somente horas pendentes ao funcionário, aplique também `supabase/employee_pending_hours.sql`, primeiro em um banco de testes. A consulta é restrita ao próprio funcionário e inclui apenas jornadas completas ainda não acertadas; jornadas noturnas são retiradas integralmente pelo período da data de entrada. O saldo é atualizado ao retornar à página e periodicamente, e fica indisponível se um acerto precisar de revisão ou ocorrer falha na consulta. As marcações continuam preservadas.

Com a migration de jornadas contínuas, gestores e administradores têm acesso a **Jornadas para Revisar**, com filtros por funcionário, período e situação. A lista mostra apenas jornadas sem fechamento que foram seguidas por uma nova entrada do funcionário. Outros alertas operacionais são mantidos no banco, mas não aparecem nessa lista. Os casos exibidos podem ser marcados como visualizados, em análise ou resolvidos com justificativa auditada.

Com a migration de reconciliação, um lançamento manual pode completar uma jornada com marcações não vinculadas: se a sequência cronológica for inequívoca, terminar em saída e não conflitar com outras jornadas, o sistema vincula as marcações e encerra a jornada aberta sem alterar horários ou status, registrando auditoria. Jornadas fechadas que contêm apenas marcações rejeitadas não impedem essa reconciliação. Para instalar essa correção em um banco existente, teste e reaplique `supabase/reconcile_late_attendance.sql`; isso não reconcilia registros antigos automaticamente. Marcações pendentes permanecem pendentes. Horários iguais, jornadas sobrepostas e sequências incompletas ou conflitantes exigem revisão; alertas anteriores permanecem no histórico. Após o lançamento, confira os avisos e **Jornadas para Revisar**. Se uma saída registrada divergir de uma jornada ainda aberta na mesma data ou numa jornada cadastrada como noturna, o funcionário recebe aviso para procurar o administrador; nas demais jornadas, uma nova entrada em outra data pode iniciar outra jornada e gerar alerta para a anterior.

Na marcação facial, uma saída definitiva após uma saída para intervalo sem retorno exige confirmação; a saída continua disponível para registrar o horário real. Se a marcação for salva sem vínculo, tiver erro de processamento ou alerta de sequência, o funcionário é orientado a procurar o administrador e a não repetir a marcação. O aviso também aparece se não for possível verificar a associação.

Para disponibilizar o encerramento automático diário, aplique `supabase/daily_alert_resolution.sql` primeiro em um banco de testes com Supabase Cron disponível. A opção começa desativada e deve ser ativada separadamente por um gestor ou administrador em **Jornadas para Revisar**. A rotina agendada verifica a cada hora os alertas criados antes da data atual em `America/Campo_Grande`, marcando-os como resolvidos com identificação automática e auditoria; o histórico e as observações são preservados. O encerramento automático não significa que houve revisão ou correção. O mesmo tipo de alerta para a mesma jornada ou marcação não é gerado novamente, mas outros tipos de alerta ainda podem aparecer. O contador da página é atualizado ao recarregá-la. Se o Cron estiver indisponível, a execução fica pendente até uma execução posterior bem-sucedida; monitore o histórico do job no Supabase.

Se o funcionário esquecer a senha, um administrador ou gestor pode abrir **Funcionários → Redefinir senha**, definir uma senha temporária e entregá-la em particular. A alteração é registrada na auditoria; por segurança, a senha não é exibida novamente nem enviada por e-mail.

Para remover um funcionário da equipe ativa sem perder o histórico, use **Arquivar funcionário**. O acesso vinculado é desativado e as marcações são preservadas para relatórios. Um funcionário arquivado pode ser restaurado pela mesma tela; isso reativa o perfil de acesso.

Para apagar um funcionário e os registros de ponto associados, use **Excluir definitivamente**. A ação exige confirmação digitando o nome e também remove a conta vinculada. Essa exclusão é irreversível; use **Arquivar** quando precisar preservar o histórico.

O acesso abre a câmera e apresenta **Bater Ponto**. Ao reconhecer um funcionário, a sessão é iniciada e o sistema registra a próxima marcação prevista do dia (entrada, saída para almoço, retorno ou saída), com GPS e revisão pendente. Se o rosto não for reconhecido três vezes, a câmera falhar ou a permissão for recusada, o sistema encerra a câmera e abre o login manual. O fallback aceita o nome, a matrícula ou o código de registro e a senha. O nome precisa identificar uma única conta ativa; nomes duplicados impedem o login por nome. O limite de tentativas no navegador é complementado por rate limiting temporário no endpoint; configure também proteção persistente no proxy/plataforma de produção para ambientes de maior risco.

A localização usa a permissão de geolocalização do navegador somente no momento em que o funcionário registra o ponto; latitude, longitude e precisão estimada são salvas com a marcação e podem ser abertas no mapa. Não há rastreamento em segundo plano. O navegador exige HTTPS para geolocalização fora de `localhost`. Coordenadas são fornecidas pelo dispositivo e não são prova infalível de presença.

### Reconhecimento facial

Antes de cadastrar um rosto, o administrador/gestor deve obter e guardar o consentimento escrito do funcionário conforme o procedimento da empresa. Em **Funcionários**, use **Cadastrar rosto** ou **Atualizar rosto** e mantenha somente o funcionário diante da câmera. O cadastro exige conta de acesso ativa e vinculada. Para revogar, use **Remover rosto**; arquivar o funcionário também apaga o modelo e os desafios faciais pendentes.

A detecção e a criação do modelo acontecem no navegador. Nenhuma foto ou vídeo é enviado ao servidor nem armazenado. O servidor recebe somente o descriptor numérico e guarda o template criptografado com AES-256-GCM; as tabelas `employee_face_templates` e `face_auth_challenges` não permitem acesso direto por `anon`/`authenticated` e são usadas pelas APIs do servidor. O modelo fica associado ao funcionário e à empresa. Não reutilize o template para outras finalidades.

O reconhecimento facial requer câmera e HTTPS em produção. A busca atual suporta até 5.000 modelos faciais; acima desse limite, o sistema interrompe a busca e orienta o uso do login manual. A marcação também requer permissão de localização GPS, como a marcação própria existente. Se o GPS for negado após a validação do rosto, a sessão será iniciada, mas o ponto não será gravado; abra **Meu ponto** para concluir manualmente. Os registros faciais ficam identificados como `web_face` em `attendance_records.source`.

O fluxo atual não tem detecção de vivacidade e pode ser enganado por uma foto ou vídeo apresentado à câmera. Portanto, o reconhecimento facial não prova, sozinho, que o funcionário está fisicamente presente; mantenha revisão e controles organizacionais. O login manual permanece disponível como contingência. Os modelos YuNet e SFace estão em `public/models`, com os textos de licença em `third_party/licenses`; o runtime ONNX é servido localmente.

### Marcação sem passkey

O cadastro e a autenticação de passkeys (Face ID, Windows Hello e outras credenciais do aparelho) foram removidos. O acesso facial pela câmera do celular continua disponível, assim como o login com senha e a marcação própria pela sessão autenticada. Ao executar `supabase/secure_rls.sql`, as credenciais e desafios antigos de passkey são removidos do banco; marcações de ponto anteriores permanecem no histórico.
